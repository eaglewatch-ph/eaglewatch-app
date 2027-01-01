/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { renderHook } from '@testing-library/react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  runQueueOnce, backoffMs, DRAIN_LOCK_NAME, LOCK_HELD_RECHECK_MS,
  _resetRunQueueMemoryForTests, _runQueueMemorySizeForTests,
} from '@/lib/offline/run-queue'
import { enqueue, listQueue, retryFailed, SENDING_LEASE_MS, STALE_MS, type QueueItem, type PendingPhoto } from '@/lib/offline/queue'
import { registerQueueHandler, _clearHandlersForTests, type QueueHandler } from '@/lib/offline/queue-handlers'
import { UNKNOWN_FORM_MESSAGE } from '@/lib/offline/retired-forms'
import { idbClear, idbGet, idbPut, idbTransaction, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'

// Passthrough spy on idbPut (a test can make every queue write fail; the real one answers false, never throws).
// Failed READS are driven through fake-indexeddb itself (abortNextReads above), not by mocking the read helper.
// The ownership transactions (claim, completion, reclaim, retry) go through idbTransaction; a "writes fail" test fails both.
const realPut = vi.hoisted(() => ({ fn: null as null | ((store: string, value: unknown) => Promise<boolean>), tx: null as null | ((...a: unknown[]) => Promise<unknown>) }))
vi.mock('@/lib/offline/idb', async (orig) => {
  const actual = await orig<typeof import('@/lib/offline/idb')>()
  realPut.fn = actual.idbPut as never
  realPut.tx = actual.idbTransaction as never
  return {
    ...actual,
    idbPut: vi.fn((store: string, value: unknown) => realPut.fn!(store, value)),
    idbTransaction: vi.fn((...a: unknown[]) => realPut.tx!(...a)),
  }
})

type NewItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>
function item(over: Partial<NewItem> = {}): NewItem {
  return {
    id: over.id ?? crypto.randomUUID(), formId: over.formId ?? 'f1', userId: over.userId ?? 'u1',
    clientSubmissionId: over.clientSubmissionId ?? 'cs1', kind: over.kind ?? 'formdata',
    payload: over.payload ?? [['a', 'b']], doneUrls: over.doneUrls ?? [],
    pendingPhotos: over.pendingPhotos ?? [], label: over.label ?? 'L',
  }
}
import { mockLocalUser } from './helpers/local-user'
import { setRowFailed } from './helpers/queue-rows'
import { markSignedOutLatch, resetSignedOutLatchForTests } from '@/lib/offline/notices'
import { clearDraftsByPrefix, DEFAULT_TTL_MS, DRAFT_PREFIX, draftKey, writeDraft } from '@/lib/forms/draft-storage'
import { submitWithOfflineFallback, type SubmitWithOfflineFallbackOpts } from '@/lib/offline/submit-with-offline-fallback'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())

const okUpload = vi.fn(async () => ({ ok: true as const, url: 'https://x/p.jpg' }))

/**
 * Makes the next `count` whole-store reads (getAll) abort their transaction, which is what a storage error
 * does to a read. Goes through fake-indexeddb itself, so the real read helpers see a real abort. Returns the restore function.
 */
function abortNextReads(count: number): () => void {
  const orig = IDBObjectStore.prototype.getAll
  let left = count
  const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
    const req = orig.apply(this, args)
    if (left > 0) { left--; const tx = this.transaction; queueMicrotask(() => { try { tx.abort() } catch { /* already finished */ } }) }
    return req
  })
  return () => spy.mockRestore()
}

describe('run-queue', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
  })

  it('replays a pending item via its handler and dequeues on ok', async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  it('keeps an ok-with-note replay as a noted item, reports it once, and never replays it again', async () => {
    const note = 'Day-off already filed for that day — this copy was not sent again.'
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const, note }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    const onNote = vi.fn()
    await runQueueOnce({ upload: okUpload, onNote })
    expect(await listQueue()).toMatchObject([{ id: 'a', status: 'noted', note }])
    expect(onNote).toHaveBeenCalledOnce()
    expect(onNote.mock.calls[0][0]).toMatchObject({ id: 'a' })
    expect(onNote.mock.calls[0][1]).toBe(note)
    await runQueueOnce({ upload: okUpload, onNote })
    expect(h).toHaveBeenCalledOnce()
    expect(onNote).toHaveBeenCalledOnce()
  })

  it('does not call onNote for a plain ok', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    await enqueue(item({ id: 'a' }))
    const onNote = vi.fn()
    await runQueueOnce({ upload: okUpload, onNote })
    expect(onNote).not.toHaveBeenCalled()
    expect(await listQueue()).toEqual([])
  })

  it('only drains items for the current user', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    await enqueue(item({ id: 'a', userId: 'u1' }))
    mockLocalUser('u2') // enqueue admits only the signed-in user's own items
    await enqueue(item({ id: 'b', userId: 'u2' }))
    mockLocalUser('u1')
    await runQueueOnce({ upload: okUpload })
    expect((await listQueue()).map((r) => r.id)).toEqual(['b'])
  })

  it('uploads pending photo blobs and passes the urls to the handler', async () => {
    const seen: Record<string, string[]>[] = []
    registerQueueHandler('f1', async (_i, urls) => { seen.push(urls); return { ok: true } })
    const photo: PendingPhoto = { field: 'photo_urls', multiple: true, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: okUpload })
    expect(okUpload).toHaveBeenCalledOnce()
    expect(seen[0]).toEqual({ photo_urls: ['https://x/p.jpg'] })
  })

  it('a failed photo upload bumps the attempt and leaves the item pending', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const badUpload = vi.fn(async () => ({ ok: false as const, error: 'down' }))
    const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: badUpload })
    const it = (await listQueue())[0]
    expect(it).toMatchObject({ status: 'pending', attempts: 1 })
  })

  it('transient handler result bumps attempt; permanent marks failed', async () => {
    registerQueueHandler('t', async () => ({ ok: false, transient: true, error: 'rate' }))
    registerQueueHandler('p', async () => ({ ok: false, transient: false, error: 'bad' }))
    await enqueue(item({ id: 't', formId: 't' }))
    await enqueue(item({ id: 'p', formId: 'p' }))
    await runQueueOnce({ upload: okUpload })
    const rows = await listQueue()
    expect(rows.find((r) => r.id === 't')).toMatchObject({ status: 'pending', attempts: 1 })
    expect(rows.find((r) => r.id === 'p')).toMatchObject({ status: 'failed' })
  })

  // #724: with the login off, storage refuses the photo under row-level security. The plain upload text sent the guard
  // looking for signal; the queue must name the login. movement-documents' policy also checks role and path: generic text.
  it.each([
    ['photos', 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.'],
    ['videos', 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.'],
    ['movement-documents', 'Photo upload failed — will retry.'],
  ] as const)('a denied upload to %s stays queued with its reason, handler not called', async (bucket, reason) => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const deniedUpload = vi.fn(async () => ({ ok: false as const, error: 'Upload failed (400).', denied: true as const }))
    const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket, folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: deniedUpload })
    expect(await listQueue()).toMatchObject([{ id: 'a', status: 'pending', lastError: reason }])
    expect(h).not.toHaveBeenCalled()
  })

  // #759: a report the 14-day rule failed stays stored 'pending', so Retry answered 'lost' and did nothing; one stored
  // 'failed' went back to 'pending' and was read as too old again, never sent.
  it.each(['pending', 'failed'] as const)('Retry sends a report over 14 days old that was stored %s (#759)', async (status) => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await idbPut('queue', { ...item({ id: 'a' }), v: 1, status, attempts: 1, savedAt: Date.now() - STALE_MS - 60_000 })
    expect(await retryFailed('a')).toBe('applied')
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  // #760: with the login off, storage refuses a photo only after the whole body is sent, so a blocked row sent it again
  // every minute on the guard's mobile data. A row refused before asks first.
  const loginOffText = 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.'
  const blockedPhoto: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
  const day = 24 * 60 * 60 * 1000

  it.each([
    ['stamped blockedAt', () => ({ blockedAt: Date.now() - 3_600_000 })],
    // An older row says it only in lastError, which Retry rewrites: the refusal must survive the tap.
    ['an older row, after Retry', () => ({ savedAt: Date.now() - 30 * day, lastAttemptAt: Date.now() - 15 * day })],
  ])('%s with the login still off sends no photo and keeps the login sentence (#760)', async (name, over) => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await idbPut('queue', { ...item({ id: 'a', pendingPhotos: [blockedPhoto] }), v: 1, status: 'pending', attempts: 1, savedAt: Date.now() - day, lastAttemptAt: Date.now() - 3_600_000, lastError: loginOffText, ...over() })
    if (name === 'an older row, after Retry') expect(await retryFailed('a')).toBe('applied')
    const checkLogin = vi.fn(async () => 'inactive' as const)
    await runQueueOnce({ upload: okUpload, checkLogin })
    expect(checkLogin).toHaveBeenCalledOnce()
    expect(okUpload).not.toHaveBeenCalled()
    expect(h).not.toHaveBeenCalled()
    expect(await listQueue()).toMatchObject([{ id: 'a', status: 'pending', lastError: loginOffText }])
  })

  // The check must never strand a report: a login turned back on, or a check that got no answer, uploads as before.
  it.each(['active', 'unknown'] as const)('a refused row uploads its photo when the login check says %s (#760)', async (answer) => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    await idbPut('queue', { ...item({ id: 'a', pendingPhotos: [blockedPhoto] }), v: 1, status: 'pending', attempts: 1, savedAt: Date.now() - day, blockedAt: Date.now() - 3_600_000 })
    const checkLogin = vi.fn(async () => answer)
    await runQueueOnce({ upload: okUpload, checkLogin })
    expect(checkLogin).toHaveBeenCalledOnce()
    expect(okUpload).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  it('a row never refused by an account gate makes no login check (#760)', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    await enqueue(item({ id: 'a', pendingPhotos: [blockedPhoto] }))
    const checkLogin = vi.fn(async () => 'inactive' as const)
    await runQueueOnce({ upload: okUpload, checkLogin })
    expect(checkLogin).not.toHaveBeenCalled()
    expect(okUpload).toHaveBeenCalledOnce()
  })

  it('an unknown formId fails with a plain-English message, without uploading', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', formId: 'unknown', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: okUpload })
    expect(okUpload).not.toHaveBeenCalled()
    const row = (await listQueue())[0]
    expect(row).toMatchObject({ status: 'failed', lastError: UNKNOWN_FORM_MESSAGE })
    expect(row.lastError).not.toContain('unknown')
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ kind: 'unknown' }))
    warn.mockRestore()
  })

  it.each(['accessibility-sp', 'accessibility-det'])('a retired %s item fails with the retired-form message and uploads nothing', async (formId) => {
    const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', formId, pendingPhotos: [photo] }))
    await runQueueOnce({ upload: okUpload })
    expect(okUpload).not.toHaveBeenCalled()
    expect((await listQueue())[0]).toMatchObject({
      status: 'failed',
      lastError: "Supervisor Accessibility was retired, so this saved form was not filed and can't be sent. Your other saved forms are not affected — tap Discard to remove it.",
    })
  })

  it('skips an item still inside its backoff window', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    // attempt #1 just happened → still backing off
    const now = 100_000
    await runQueueOnce({ upload: okUpload, now: () => now, _seedAttempt: { id: 'a', attempts: 1, at: now - 100 } })
    expect(h).not.toHaveBeenCalled()
  })

  it('backoffMs grows then caps', () => {
    expect(backoffMs(0)).toBe(2000)
    expect(backoffMs(1)).toBe(4000)
    expect(backoffMs(10)).toBe(5 * 60 * 1000) // capped
  })

  it('drains pending items oldest-first (savedAt order)', async () => {
    const order: string[] = []
    registerQueueHandler('f1', async (i) => { order.push(i.id); return { ok: true } })
    // Seed out of insertion order via direct idbPut so savedAt is explicit.
    const { idbPut } = await import('@/lib/offline/idb')
    await idbPut('queue', { ...item({ id: 'newer' }), v: 1, status: 'pending' as const, attempts: 0, savedAt: 2000 })
    await idbPut('queue', { ...item({ id: 'older' }), v: 1, status: 'pending' as const, attempts: 0, savedAt: 1000 })
    await runQueueOnce({ upload: okUpload })
    expect(order).toEqual(['older', 'newer'])
  })

  it('marks an item with an unrecognized version as failed (no mis-replay)', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const { idbPut } = await import('@/lib/offline/idb')
    await idbPut('queue', { ...item({ id: 'a' }), v: 99 as 1, status: 'pending' as const, attempts: 0, savedAt: Date.now() })
    await runQueueOnce({ upload: okUpload })
    const { listQueue } = await import('@/lib/offline/queue')
    const rows = await listQueue()
    expect(rows.find((r) => r.id === 'a')).toMatchObject({ status: 'failed' })
    expect(h).not.toHaveBeenCalled()
  })

  it('a storage size/type rejection marks the item failed with the clear message (no retry loop)', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const msg = 'This file is too large (max 10 MB).'
    const rejecting = vi.fn(async () => ({ ok: false as const, error: msg, rejected: 'too-large' as const }))
    const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: rejecting })
    expect((await listQueue())[0]).toMatchObject({ status: 'failed', lastError: msg })
    expect(h).not.toHaveBeenCalled()
    await runQueueOnce({ upload: rejecting })
    expect(rejecting).toHaveBeenCalledOnce() // a failed item is never picked up again
  })

  it('an account mismatch from the uploader is NOT a rejection: the row stays retryable (never failed)', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const mismatch = vi.fn(async () => ({ ok: false as const, error: 'This phone is now signed in to a different account.', accountMismatch: true as const }))
    const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
    await enqueue(item({ id: 'a', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: mismatch })
    const row = (await listQueue())[0]
    expect(row.status).not.toBe('failed')
    expect(h).not.toHaveBeenCalled()
  })

  it('uploads a type-less blob with a type derived from its file name', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const seen: string[] = []
    const capture = vi.fn(async (f: File) => { seen.push(f.type); return { ok: true as const, url: 'https://x/p' } })
    const photo = (name: string): PendingPhoto => ({ field: 'photo_urls', multiple: true, bucket: 'photos', folder: 'uir', name, blob: new Blob(['x']) })
    await enqueue(item({ id: 'a', pendingPhotos: [photo('scan.pdf'), photo('IMG_1.HEIC'), photo('mystery')] }))
    await runQueueOnce({ upload: capture })
    expect(seen).toEqual(['application/pdf', 'image/heic', 'application/octet-stream'])
  })
})

// Items orphaned in 'sending' (tab closed / phone slept mid-send) used to be
// invisible to the drain forever: it only ever looked at 'pending'.
describe('run-queue: reclaiming an orphaned sending item', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
  })

  const T0 = Date.now() - 60 * 60 * 1000 // recent enough that the 14-day stale rule (real clock) stays out of the way
  async function seedSending(over: Partial<QueueItem> & { id: string }): Promise<void> {
    await idbPut('queue', {
      ...item({ id: over.id, userId: over.userId ?? 'u1' }), v: 1, status: 'sending' as const,
      attempts: 0, savedAt: T0, ...over,
    } as QueueItem)
  }
  const raw = (id: string) => idbGet<QueueItem>('queue', id)

  it('reclaims an expired sending row (sendingAt) and replays it in the same pass', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'a', sendingAt: T0 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(h).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  it('a reclaimed row that then fails again is a pending retry; the interruption is not a completed attempt, the failed resend is', async () => {
    registerQueueHandler('f1', async () => ({ ok: false, transient: true, error: 'rate' }))
    await seedSending({ id: 'a', sendingAt: T0 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(await raw('a')).toMatchObject({ status: 'pending', attempts: 1, lastError: 'rate' })
    expect((await raw('a'))!.sendingAt).toBeUndefined()
  })

  it('an orphan of an unknown form fails after reclaim instead of staying in sending', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await seedSending({ id: 'a', formId: 'unknown', sendingAt: T0 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(await raw('a')).toMatchObject({ status: 'failed' })
    vi.restoreAllMocks()
  })

  it('a legacy sending row without sendingAt falls back to lastAttemptAt', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'a', attempts: 1, lastAttemptAt: T0 + 5_000, savedAt: T0 - 1_000 })
    // Expired against lastAttemptAt (T0+5000), would NOT be expired against nothing newer.
    await runQueueOnce({ upload: okUpload, now: () => T0 + 5_000 + SENDING_LEASE_MS + 1 })
    expect(h).toHaveBeenCalledOnce()
  })

  it('a legacy sending row is judged by lastAttemptAt, not the older savedAt', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'a', attempts: 1, lastAttemptAt: T0 + 5_000, savedAt: T0 - 1_000 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + 5_000 + SENDING_LEASE_MS })
    expect(h).not.toHaveBeenCalled()
    expect(await raw('a')).toMatchObject({ status: 'sending' })
  })

  it('a legacy sending row with neither falls back to savedAt', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'a', savedAt: T0 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(h).toHaveBeenCalledOnce()
  })

  it('does not reclaim a sending row whose lease is still fresh', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'a', sendingAt: T0 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS })
    expect(h).not.toHaveBeenCalled()
    expect(await raw('a')).toMatchObject({ status: 'sending', attempts: 0, sendingAt: T0 })
  })

  it('returns when the earliest still-fresh sending lease runs out, so the caller can drain again then (R1-B1)', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await seedSending({ id: 'a', sendingAt: T0 })
    await seedSending({ id: 'b', sendingAt: T0 + 60_000 })
    const { recheckAt: next } = await runQueueOnce({ upload: okUpload, now: () => T0 + 61_000 })
    expect(next).toBe(T0 + SENDING_LEASE_MS + 1)
    // at that moment the row is reclaimed and replayed
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    expect((await runQueueOnce({ upload: okUpload, now: () => next! })).recheckAt).toBe(T0 + 60_000 + SENDING_LEASE_MS + 1)
    expect(h).toHaveBeenCalledOnce()
    expect(await raw('b')).toMatchObject({ status: 'sending' })
  })

  it('returns null when no other fresh sending row is left to wait for', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await enqueue(item({ id: 'a' }))
    expect(await runQueueOnce({ upload: okUpload })).toEqual({ ran: true, recheckAt: null })
    await seedSending({ id: 'theirs', userId: 'u2', sendingAt: T0 })
    expect(await runQueueOnce({ upload: okUpload, now: () => T0 + 1 })).toEqual({ ran: true, recheckAt: null }) // another user's row is not ours to wait for
  })

  it('does not touch another user\'s expired sending row', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'theirs', userId: 'u2', sendingAt: T0 })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(h).not.toHaveBeenCalled()
    expect(await raw('theirs')).toMatchObject({ status: 'sending', attempts: 0, sendingAt: T0 })
  })

  // Reclaim must not turn a never-sent orphan into a stale failure it never gets to resend (R1-F1).
  const OLD = Date.now() - 15 * 24 * 60 * 60 * 1000

  it('an old orphan whose first send was interrupted (attempts 0) is sent once before the 14-day rule can apply', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await seedSending({ id: 'a', sendingAt: T0, attempts: 0, savedAt: OLD })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(h).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  it('an old orphan that is interrupted a second time is counted, then the 14-day rule fails it with a truthful message', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    // lastAttemptAt = the marker the first reclaim leaves: this row was already given its free resend.
    await seedSending({ id: 'a', sendingAt: T0, attempts: 0, lastAttemptAt: T0 - 1_000, savedAt: OLD })
    await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(h).not.toHaveBeenCalled()
    const [row] = await listQueue()
    expect(row).toMatchObject({ id: 'a', status: 'failed', attempts: 1, lastError: 'Sending was interrupted.' })
  })

  it('crash loop: an orphan that keeps killing the tab gets a free resend, then every further interruption counts', async () => {
    const seen: Array<Pick<QueueItem, 'attempts' | 'status'>> = []
    let last: QueueItem | undefined
    registerQueueHandler('f1', async (i) => {
      last = (await raw(i.id))!
      seen.push({ attempts: last.attempts, status: last.status })
      throw new Error('tab died') // swallowed below: we put the "died while sending" row back by hand
    })
    await seedSending({ id: 'a', sendingAt: T0, attempts: 0 })
    let clock = T0 + SENDING_LEASE_MS + 1
    for (let pass = 0; pass < 3; pass++) {
      await runQueueOnce({ upload: okUpload, now: () => clock })
      // The tab died mid-send: restore the row exactly as the dead sender left it.
      await idbPut('queue', { ...last!, sendingAt: clock })
      clock += SENDING_LEASE_MS + 1
    }
    // pass 1: free resend (attempts still 0 while sending); passes 2 and 3: the interruption was counted first.
    expect(seen.map((s) => s.attempts)).toEqual([0, 1, 2])
  })

  it('stamps sendingAt from the injected clock while a send is in flight', async () => {
    let during: QueueItem | undefined
    registerQueueHandler('f1', async (i) => { during = await raw(i.id); return { ok: true } })
    await enqueue(item({ id: 'a' }))
    await runQueueOnce({ upload: okUpload, now: () => 42 })
    expect(during).toMatchObject({ status: 'sending', sendingAt: 42 })
  })
})

describe('run-queue: cross-tab single-flight (Web Locks)', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('skips the drain when another tab holds the lock (callback gets null)', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb(null))
    vi.stubGlobal('navigator', { locks: { request } })
    await runQueueOnce({ upload: okUpload })
    expect(request).toHaveBeenCalledWith(DRAIN_LOCK_NAME, { ifAvailable: true }, expect.any(Function))
    expect(h).not.toHaveBeenCalled()
    expect((await listQueue())[0].status).toBe('pending')
  })

  it('drains when the lock is granted', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb({ name: DRAIN_LOCK_NAME }))
    vi.stubGlobal('navigator', { locks: { request } })
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledOnce()
  })

  it('still drains when navigator.locks is absent', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    vi.stubGlobal('navigator', {})
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledOnce()
  })

  it('still drains when locks.request throws synchronously or rejects before running', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    vi.stubGlobal('navigator', { locks: { request: () => { throw new Error('SecurityError') } } })
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledOnce()

    await enqueue(item({ id: 'b' }))
    vi.stubGlobal('navigator', { locks: { request: () => Promise.reject(new Error('SecurityError')) } })
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledTimes(2)
  })

  it('still drains when reading navigator.locks itself throws', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    vi.stubGlobal('navigator', { get locks(): never { throw new Error('denied') } })
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledOnce()
  })

  it('keeps the same-tab lock: a second call while one is draining returns without a second drain', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const h = vi.fn(async () => { await gate; return { ok: true as const } })
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    const first = runQueueOnce({ upload: okUpload })
    await vi.waitFor(() => expect(h).toHaveBeenCalledOnce())
    await runQueueOnce({ upload: okUpload })
    release(); await first
    expect(h).toHaveBeenCalledOnce()
  })
})

// One scheduling rule (retry on schedule): a re-check is never sooner than this after the call that computed it.
const RECHECK_FLOOR_MS = 1_000

// Round 2 of PR #1863: after a drain, a 'sending' row of this user must never be left with nobody
// scheduled to revisit it (R2-B1 lease expired mid-drain, R2-F1 skipped drain), and a reclaimed
// future-stamped row must be sendable at once (R2-B2).
describe('run-queue: no sending row is left behind (R2)', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  const T0 = Date.now() - 60 * 60 * 1000
  async function seedSending(over: Partial<QueueItem> & { id: string }): Promise<void> {
    await idbPut('queue', {
      ...item({ id: over.id, userId: over.userId ?? 'u1' }), v: 1, status: 'sending' as const,
      attempts: 0, savedAt: T0, ...over,
    } as QueueItem)
  }
  const raw = (id: string) => idbGet<QueueItem>('queue', id)
  const lockHeldElsewhere = () => vi.stubGlobal('navigator', {
    locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb(null) },
  })

  it('R2-B1: a lease that expires while another item uploads is reclaimed and sent in the same call', async () => {
    let clock = T0 + SENDING_LEASE_MS - 30_000 // orphan A has 30 s of lease left
    const sent: string[] = []
    registerQueueHandler('f1', async (i) => {
      sent.push(i.id)
      if (i.id === 'b') clock += 40_000 // B's upload+send takes 40 s: A's lease runs out meanwhile
      return { ok: true as const }
    })
    await seedSending({ id: 'a', sendingAt: T0 })
    await enqueue(item({ id: 'b' }))
    const res = await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(sent).toEqual(['b', 'a'])
    expect(await listQueue()).toEqual([])
    expect(res).toEqual({ ran: true, recheckAt: null })
  })

  it('R2-B1: the extra pass is bounded; an expired row that persists is re-checked later, not retried in a loop', async () => {
    let clock = T0
    let calls = 0
    registerQueueHandler('f1', async () => {
      calls++
      // Every send leaves another expired 'sending' row behind (e.g. a tab without Web Locks).
      await seedSending({ id: `z${calls}`, sendingAt: clock - 2 * SENDING_LEASE_MS })
      return { ok: true as const }
    })
    await enqueue(item({ id: 'b' }))
    const res = await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(calls).toBe(2) // b, then the one extra pass sends z1; z2 is left for the scheduled re-check
    expect(res.ran).toBe(true)
    expect(res.recheckAt).toBe(clock + RECHECK_FLOOR_MS) // an expired row still in the way: look again at the floor, not at once
  })

  it('R2-F1: a drain skipped because another tab holds the lock still says when to look again', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    lockHeldElsewhere()
    // Nothing waiting: nothing to schedule.
    expect(await runQueueOnce({ upload: okUpload, now: () => T0 })).toEqual({ ran: false, recheckAt: null })
    // The other tab's fresh lease (10 s left) is shorter than the lock-held minimum wait: the holder drains, this tab looks at +30 s.
    await seedSending({ id: 'a', sendingAt: T0 - SENDING_LEASE_MS + 10_000 })
    expect(await runQueueOnce({ upload: okUpload, now: () => T0 })).toEqual({
      ran: false, recheckAt: T0 + LOCK_HELD_RECHECK_MS,
    })
    // A lease that runs out later than that still wins.
    await seedSending({ id: 'a', sendingAt: T0 - SENDING_LEASE_MS + 100_000 })
    expect(await runQueueOnce({ upload: okUpload, now: () => T0 })).toEqual({
      ran: false, recheckAt: T0 + 100_000 + 1,
    })
    expect(h).not.toHaveBeenCalled()
    expect(await raw('a')).toMatchObject({ status: 'sending' }) // read-only: a skipped drain touches nothing
  })

  it('R2-F1: a skipped drain with only an eligible pending row left (lock holder may die) re-checks after the lock-held wait (30 s)', async () => {
    lockHeldElsewhere()
    await enqueue(item({ id: 'b' }))
    expect(await runQueueOnce({ upload: okUpload, now: () => T0 })).toEqual({
      ran: false, recheckAt: T0 + LOCK_HELD_RECHECK_MS,
    })
  })

  it('R2-F1: an expired row seen while the lock is held elsewhere is looked at again after the lock-held wait (30 s), never immediately', async () => {
    lockHeldElsewhere()
    await seedSending({ id: 'a', sendingAt: T0 })
    const res = await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 5 })
    expect(res.ran).toBe(false)
    expect(res.recheckAt).toBe(T0 + SENDING_LEASE_MS + 5 + LOCK_HELD_RECHECK_MS)
  })

  it('R2-F1: the same-tab "already draining" skip also reports a re-check, only for this user\'s rows', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    registerQueueHandler('f1', async () => { await gate; return { ok: true as const } })
    await enqueue(item({ id: 'a' }))
    await seedSending({ id: 'theirs', userId: 'u2', sendingAt: T0 })
    const first = runQueueOnce({ upload: okUpload })
    await vi.waitFor(async () => expect((await raw('a'))?.status).toBe('sending'))
    const second = await runQueueOnce({ upload: okUpload })
    expect(second.ran).toBe(false)
    expect(second.recheckAt).not.toBeNull() // a is ours and waiting; u2's expired row is not
    release(); await first
  })

  it('R2-B2: a future-stamped row that is not a first interruption is sent in the same pass', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const now = T0 + 1_000_000
    await seedSending({ id: 'a', attempts: 1, lastAttemptAt: now - 5_000, sendingAt: now + 60 * 60 * 1000 })
    await runQueueOnce({ upload: okUpload, now: () => now })
    expect(h).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  it('R2-B2: when the resend of a future-stamped row fails, the stored stamp is not ahead of the clock', async () => {
    registerQueueHandler('f1', async () => ({ ok: false, transient: true, error: 'rate' }))
    const now = T0 + 1_000_000
    await seedSending({ id: 'a', attempts: 1, lastAttemptAt: now - 5_000, sendingAt: now + 60 * 60 * 1000 })
    await runQueueOnce({ upload: okUpload, now: () => now })
    const row = (await raw('a'))!
    expect(row).toMatchObject({ status: 'pending', attempts: 3 }) // interruption counted, failed resend counted
    expect(row.lastAttemptAt).toBeLessThanOrEqual(now)
  })

  it('R2-B2: a pending row whose lastAttemptAt is ahead of the clock is not held back until the clock catches up', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const now = T0 + 1_000_000
    await idbPut('queue', {
      ...item({ id: 'a' }), v: 1, status: 'pending' as const, attempts: 2, savedAt: T0, lastAttemptAt: now + 60 * 60 * 1000,
    } as QueueItem)
    await runQueueOnce({ upload: okUpload, now: () => now })
    expect(h).toHaveBeenCalledOnce()
  })
})

// Rounds 3-5 of PR #1863, replaced by ONE scheduling rule (retry on schedule, owner decision 2026-11-12):
// after every drain attempt, ran or skipped, the result is the earliest moment any waiting row of this
// user becomes eligible (lease expiry, backoff end, or now), floored at +1 s and capped at +5 min.
describe('run-queue: retry on schedule (R3-F1, R4, R5, #1874)', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  const base = Date.now()
  const rowAt = (id: string, age: number, over: Partial<QueueItem> = {}): QueueItem => ({
    ...item({ id }), v: 1, status: 'pending' as const, attempts: 0, savedAt: base - age, ...over,
  } as QueueItem)
  const raw = (id: string) => idbGet<QueueItem>('queue', id)
  const lockHeldElsewhere = () => vi.stubGlobal('navigator', {
    locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb(null) },
  })

  it('R3-F1: a row that becomes pending while the drain is sending is not lost: the drain schedules it at the floor, and the next call sends it', async () => {
    let clock = base
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const sent: string[] = []
    registerQueueHandler('f1', async (i) => {
      sent.push(i.id)
      if (i.id === 'a') await gate
      return { ok: true as const }
    })
    await enqueue(item({ id: 'a' }))
    const first = runQueueOnce({ upload: okUpload, now: () => clock })
    await vi.waitFor(() => expect(sent).toEqual(['a']))
    await idbPut('queue', rowAt('b', 60_000, { attempts: 1, lastAttemptAt: 0 })) // the Retry on row 2 while row 1 is still sending
    const skipped = await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(skipped).toEqual({ ran: false, recheckAt: clock + RECHECK_FLOOR_MS }) // read-only, and says when to look
    release()
    expect(await first).toEqual({ ran: true, recheckAt: clock + RECHECK_FLOOR_MS })
    expect(sent).toEqual(['a'])
    clock += RECHECK_FLOOR_MS
    expect(await runQueueOnce({ upload: okUpload, now: () => clock })).toEqual({ ran: true, recheckAt: null })
    expect(sent).toEqual(['a', 'b'])
    expect(await listQueue()).toEqual([])
  })

  it('skipped calls are read-only and never add a pass: however many arrive, the drain sends each row once', async () => {
    let clock = base
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const sent: string[] = []
    registerQueueHandler('f1', async (i) => {
      sent.push(i.id)
      if (i.id === 'a') await gate
      return { ok: true as const }
    })
    await enqueue(item({ id: 'a' }))
    const first = runQueueOnce({ upload: okUpload, now: () => clock })
    await vi.waitFor(() => expect(sent).toEqual(['a']))
    await idbPut('queue', rowAt('b', 60_000))
    for (let i = 0; i < 5; i++) await runQueueOnce({ upload: okUpload, now: () => clock })
    release()
    await first
    expect(sent).toEqual(['a'])
    expect((await raw('b'))?.status).toBe('pending')
  })

  it('no waiting row: null', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await enqueue(item({ id: 'a' }))
    expect(await runQueueOnce({ upload: okUpload })).toEqual({ ran: true, recheckAt: null })
  })

  it('R4-B1: a row that failed permanently in this drain and was retried meanwhile is sent by the next look', async () => {
    let clock = base
    let releaseB!: () => void
    const gateB = new Promise<void>((r) => { releaseB = r })
    const calls: string[] = []
    let aCalls = 0
    registerQueueHandler('f1', async (i) => {
      calls.push(i.id)
      if (i.id === 'a') return ++aCalls === 1 ? { ok: false as const, error: 'nope', transient: false as const } : { ok: true as const }
      await gateB
      return { ok: true as const }
    })
    await idbPut('queue', rowAt('a', 60_000))
    await idbPut('queue', rowAt('b', 50_000))
    const first = runQueueOnce({ upload: okUpload, now: () => clock })
    await vi.waitFor(() => expect(calls).toEqual(['a', 'b'])) // a failed for good, b is in flight
    expect((await raw('a'))?.status).toBe('failed')
    expect(await retryFailed('a')).toBe('applied') // what QueueFailedList's Retry does
    expect((await runQueueOnce({ upload: okUpload, now: () => clock })).ran).toBe(false) // the retry event, skipped
    releaseB()
    const res = await first
    expect(res).toEqual({ ran: true, recheckAt: clock + RECHECK_FLOOR_MS })
    clock += RECHECK_FLOOR_MS
    expect(await runQueueOnce({ upload: okUpload, now: () => clock })).toEqual({ ran: true, recheckAt: null })
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await listQueue()).toEqual([])
  })

  it('R4-F1: a row that failed transiently in this drain and is past its backoff when the drain ends is scheduled at the floor and sent', async () => {
    let clock = base
    let releaseB!: () => void
    const gateB = new Promise<void>((r) => { releaseB = r })
    const calls: string[] = []
    let aCalls = 0
    registerQueueHandler('f1', async (i) => {
      calls.push(i.id)
      if (i.id === 'a') return ++aCalls === 1 ? { ok: false as const, error: 'offline', transient: true } : { ok: true as const }
      await gateB
      return { ok: true as const }
    })
    await idbPut('queue', rowAt('a', 60_000))
    await idbPut('queue', rowAt('b', 50_000))
    const first = runQueueOnce({ upload: okUpload, now: () => clock })
    await vi.waitFor(() => expect(calls).toEqual(['a', 'b']))
    await runQueueOnce({ upload: okUpload, now: () => clock }) // the online event, skipped
    clock += backoffMs(1) + 1 // a's backoff passes while b is still uploading
    releaseB()
    const res = await first
    expect(res).toEqual({ ran: true, recheckAt: clock + RECHECK_FLOOR_MS })
    clock += RECHECK_FLOOR_MS
    await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await listQueue()).toEqual([])
  })

  it('a row backing off is scheduled at its backoff end, with or without a skipped call (#1874 at drain level)', async () => {
    let clock = base
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'offline', transient: true }))
    await idbPut('queue', rowAt('a', 60_000))
    const res = await runQueueOnce({ upload: okUpload, now: () => clock }) // fails: attempts 1, 4 s backoff
    expect(res).toEqual({ ran: true, recheckAt: base + backoffMs(1) })
    // an online event 1 s later finds the row backing off: it is not sent, and the look at the backoff end survives
    clock = base + 1_000
    const again = await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(again).toEqual({ ran: true, recheckAt: base + backoffMs(1) })
    expect((await raw('a'))?.attempts).toBe(1)
  })

  it('R5-B1: a backoff beyond 30 s is scheduled at its real end (floor 1 s, cap 5 min), and the row is sent then', async () => {
    let clock = base
    let releaseB!: () => void
    const gateB = new Promise<void>((r) => { releaseB = r })
    const calls: string[] = []
    let aCalls = 0
    registerQueueHandler('f1', async (i) => {
      calls.push(i.id)
      if (i.id === 'a') return ++aCalls === 1 ? { ok: false as const, error: 'offline', transient: true } : { ok: true as const }
      await gateB
      return { ok: true as const }
    })
    // attempts 3 (16 s backoff, last tried 20 s ago): sent now, fails again -> attempts 4 -> 32 s backoff
    await idbPut('queue', rowAt('a', 60_000, { attempts: 3, lastAttemptAt: base - 20_000 }))
    await idbPut('queue', rowAt('b', 50_000))
    const first = runQueueOnce({ upload: okUpload, now: () => clock })
    await vi.waitFor(() => expect(calls).toEqual(['a', 'b']))
    await runQueueOnce({ upload: okUpload, now: () => clock })
    releaseB()
    const res = await first
    expect(res.recheckAt).toBe(base + backoffMs(4)) // 32 s, not capped at 30 s
    clock = res.recheckAt!
    await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(await listQueue()).toEqual([])
  })

  it('the wait is floored at 1 s and capped at MAX_BACKOFF_MS (5 min), also for a long lease', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    // a pending row whose backoff ends in 100 ms: floor
    await idbPut('queue', rowAt('a', 60_000, { attempts: 1, lastAttemptAt: base - backoffMs(1) + 100 }))
    expect((await runQueueOnce({ upload: okUpload, now: () => base })).recheckAt).toBe(base + RECHECK_FLOOR_MS)
    // a fresh lease with the full 5 min left (+1 ms) is capped at 5 min
    await idbClear('queue')
    await idbPut('queue', { ...item({ id: 's' }), v: 1, status: 'sending' as const, attempts: 0, savedAt: base, sendingAt: base } as QueueItem)
    expect((await runQueueOnce({ upload: okUpload, now: () => base })).recheckAt).toBe(base + 5 * 60_000)
  })

  it('takes the earliest of a lease expiry and a backoff end', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true }))
    await idbPut('queue', { ...item({ id: 's' }), v: 1, status: 'sending' as const, attempts: 0, savedAt: base, sendingAt: base - SENDING_LEASE_MS + 20_000 } as QueueItem)
    await idbPut('queue', rowAt('p', 60_000, { attempts: 2, lastAttemptAt: base - 3_000 })) // 8 s backoff: ends in 5 s
    expect((await runQueueOnce({ upload: okUpload, now: () => base })).recheckAt).toBe(base + 5_000)
  })

  it('a lastAttemptAt ahead of the clock counts as elapsed (R2-B2): the drain sends it at once; a skipped look sees it as eligible now', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true }))
    const future = base + 60 * 60 * 1000
    await idbPut('queue', rowAt('a', 60_000, { attempts: 2, lastAttemptAt: future }))
    const res = await runQueueOnce({ upload: okUpload, now: () => base })
    expect(res.recheckAt).toBe(base + backoffMs(3)) // sent (attempts 3); the stamp is no longer ahead of the clock
    await idbClear('queue')
    await idbPut('queue', rowAt('b', 60_000, { attempts: 2, lastAttemptAt: future }))
    lockHeldElsewhere()
    // eligible now, so only the lock-held minimum wait applies (not the 1 h the stamp would imply)
    expect((await runQueueOnce({ upload: okUpload, now: () => base })).recheckAt).toBe(base + LOCK_HELD_RECHECK_MS)
  })

  it('a same-tab skip (a drain already running here) keeps the 1 s floor; its result is replaced by the running drain\'s', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const h = vi.fn(async () => { await gate; return { ok: true as const } })
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    const first = runQueueOnce({ upload: okUpload, now: () => base })
    await vi.waitFor(() => expect(h).toHaveBeenCalledOnce())
    await idbPut('queue', rowAt('b', 40_000)) // eligible now
    expect(await runQueueOnce({ upload: okUpload, now: () => base })).toEqual({ ran: false, recheckAt: base + RECHECK_FLOOR_MS })
    release(); await first
  })

  it('offline reports the same earliest due time as online (#1879): the runner timer fires once and clears itself', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true }))
    await idbPut('queue', rowAt('a', 60_000))
    vi.stubGlobal('navigator', { onLine: false })
    expect(await runQueueOnce({ upload: okUpload, now: () => base })).toEqual({ ran: true, recheckAt: base + backoffMs(1) })
    vi.stubGlobal('navigator', { onLine: false, locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb(null) } })
    expect(await runQueueOnce({ upload: okUpload, now: () => base })).toEqual({ ran: false, recheckAt: base + LOCK_HELD_RECHECK_MS })
  })

  it('an unreadable navigator.onLine counts as online', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true }))
    await idbPut('queue', rowAt('a', 60_000))
    vi.stubGlobal('navigator', { get onLine(): boolean { throw new Error('nope') } })
    expect((await runQueueOnce({ upload: okUpload, now: () => base })).recheckAt).toBe(base + backoffMs(1))
  })

  it('only this user\'s rows are waited for', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await idbPut('queue', rowAt('theirs', 60_000, { userId: 'u2' }))
    expect(await runQueueOnce({ upload: okUpload, now: () => base })).toEqual({ ran: true, recheckAt: null })
  })

  // #2491. Catches: a queued item that hits the server's hourly limit being re-sent on the 5-minute backoff curve, spending the 75/hr
  // bucket again each time, instead of waiting for the retryAfter the server named.
  it('#2491: a transient failure carrying retryAfterMs holds the row until that deadline; re-checks stay within 5 minutes', async () => {
    const THIRTY_MIN = 30 * 60_000
    const sentAt: number[] = []
    let clock = base
    registerQueueHandler('f1', async () => { sentAt.push(clock); return { ok: false as const, error: 'rate limit', transient: true as const, retryAfterMs: THIRTY_MIN } })
    await enqueue(item({ id: 'a' }))
    let first = true
    while (clock <= base + THIRTY_MIN + 10 * 60_000) {
      const res = await runQueueOnce({ upload: okUpload, now: () => clock })
      if (first) { first = false; expect(await raw('a')).toMatchObject({ status: 'pending', attempts: 1, retryAfterMs: THIRTY_MIN }) }
      if (res.recheckAt === null) break
      expect(res.recheckAt - clock).toBeLessThanOrEqual(5 * 60_000)
      clock = res.recheckAt
    }
    expect(sentAt[0]).toBe(base)
    expect(sentAt[1]).toBeGreaterThanOrEqual(base + THIRTY_MIN)
    expect(sentAt.length).toBe(2)
  })

  // #2491 (review R1-S1). Catches: a phone that closes and reopens the app re-sending a rate-limited report early, because only the
  // per-tab memory carried the server's deadline and the stored row's retryAfterMs was ignored.
  it('#2491: the stored retryAfterMs alone holds the row after the per-tab memory is gone (app reopened)', async () => {
    const THIRTY_MIN = 30 * 60_000
    const sentAt: number[] = []
    let clock = base
    registerQueueHandler('f1', async () => { sentAt.push(clock); return { ok: false as const, error: 'rate limit', transient: true as const, retryAfterMs: THIRTY_MIN } })
    await enqueue(item({ id: 'a' }))
    await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(await raw('a')).toMatchObject({ status: 'pending', attempts: 1, retryAfterMs: THIRTY_MIN })
    _resetRunQueueMemoryForTests()
    clock = base + 10 * 60_000 // past the 5-minute backoff, before the server's deadline
    await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(sentAt).toEqual([base])
    clock = base + THIRTY_MIN
    await runQueueOnce({ upload: okUpload, now: () => clock })
    expect(sentAt).toEqual([base, base + THIRTY_MIN])
  })

  // #304. Catches: a big backlog of one form (e.g. 80 inspections) re-refusing itself every hour, because after one rate-limit refusal
  // the runner kept sending the same account's other rows of that form into the same refusal: a wasted request each, and every row's attempt count and backoff inflated.
  describe('#304: one rate-limit refusal holds the same account\'s other rows of that form', () => {
    const THIRTY_MIN = 30 * 60_000
    const limited = { ok: false as const, error: 'rate limit', transient: true as const, retryAfterMs: THIRTY_MIN, rateLimited: true as const }
    const sentIds = (log: string[]) => log.slice()

    it('the second row of the same form is not sent before the deadline, and is sent after it', async () => {
      const log: string[] = []
      let refuse = true
      registerQueueHandler('f1', async (i) => { log.push(i.id); return refuse && i.id === 'a' ? limited : { ok: true as const } })
      await enqueue(item({ id: 'a', clientSubmissionId: 'csa' }))
      await enqueue(item({ id: 'b', clientSubmissionId: 'csb' }))
      let clock = base
      const first = await runQueueOnce({ upload: okUpload, now: () => clock })
      expect(sentIds(log)).toEqual(['a']) // b was not sent into the same refusal
      expect(await raw('b')).toMatchObject({ status: 'pending', attempts: 0 })
      expect(first.recheckAt).not.toBeNull()
      refuse = false
      clock = base + THIRTY_MIN - 1000
      await runQueueOnce({ upload: okUpload, now: () => clock })
      expect(sentIds(log)).toEqual(['a']) // still inside the hold
      clock = base + THIRTY_MIN
      await runQueueOnce({ upload: okUpload, now: () => clock })
      expect(sentIds(log).sort()).toEqual(['a', 'a', 'b'].sort())
      expect(await raw('b')).toBeUndefined() // sent and removed
    })

    it('a transient failure that is not a rate limit does not hold the other row', async () => {
      const log: string[] = []
      registerQueueHandler('f1', async (i) => { log.push(i.id); return i.id === 'a' ? { ok: false as const, error: 'Network — will retry.', transient: true as const } : { ok: true as const } })
      await enqueue(item({ id: 'a', clientSubmissionId: 'csa' }))
      await enqueue(item({ id: 'b', clientSubmissionId: 'csb' }))
      await runQueueOnce({ upload: okUpload, now: () => base })
      expect(sentIds(log)).toEqual(['a', 'b'])
    })

    // Catches: a delayed rate-limit answer (the row's lease was reclaimed and the row finished by another tab meanwhile) still
    // starting a fresh form-wide hold, which stalls this tab's unrelated rows of that form for up to another hour.
    it('an answer for a row that is no longer ours installs no hold', async () => {
      const log: string[] = []
      registerQueueHandler('f1', async (i) => {
        log.push(i.id)
        if (i.id !== 'a') return { ok: true as const }
        const cur = await raw('a')
        await idbPut('queue', { ...cur!, sendToken: 'another-tab' }) // another tab reclaimed the expired lease: this answer's completion is refused
        return limited
      })
      await enqueue(item({ id: 'a', clientSubmissionId: 'csa' }))
      await enqueue(item({ id: 'b', clientSubmissionId: 'csb' }))
      await runQueueOnce({ upload: okUpload, now: () => base })
      expect(sentIds(log)).toEqual(['a', 'b']) // b is not held by a stale answer
    })

    // Catches: a tab suspended while the refusal is being saved restarting the form-wide hold from the resume time, so every row of that
    // form waits past the server's deadline (up to another hour).
    it('the hold counts from the refusal, not from when the save finished', async () => {
      const log: string[] = []
      let answered = false
      let stamped = false
      registerQueueHandler('f1', async (i) => { log.push(i.id); if (i.id === 'a' && !answered) { answered = true; return limited } return { ok: true as const } })
      await enqueue(item({ id: 'a', clientSubmissionId: 'csa' }))
      await enqueue(item({ id: 'b', clientSubmissionId: 'csb' }))
      const SUSPENDED = 20 * 60_000
      // The refusal is stamped at `base`; every later read sees the clock after a 20-minute suspension.
      await runQueueOnce({ upload: okUpload, now: () => { if (!answered) return base; if (!stamped) { stamped = true; return base } return base + SUSPENDED } })
      expect(sentIds(log)).toEqual(['a'])
      await runQueueOnce({ upload: okUpload, now: () => base + THIRTY_MIN })
      expect(sentIds(log)).toContain('b') // the server's deadline has passed: b goes
    })

    it('a different form is not held', async () => {
      const log: string[] = []
      registerQueueHandler('f1', async (i) => { log.push(i.id); return limited })
      registerQueueHandler('f2', async (i) => { log.push(i.id); return { ok: true as const } })
      await enqueue(item({ id: 'a', clientSubmissionId: 'csa' }))
      await enqueue(item({ id: 'c', formId: 'f2', clientSubmissionId: 'csc' }))
      await runQueueOnce({ upload: okUpload, now: () => base })
      expect(sentIds(log).sort()).toEqual(['a', 'c'])
    })

    it('another account\'s row of the same form is not held', async () => {
      const log: string[] = []
      registerQueueHandler('f1', async (i) => { log.push(i.id); return i.id === 'a' ? limited : { ok: true as const } })
      await enqueue(item({ id: 'a', clientSubmissionId: 'csa' }))
      await runQueueOnce({ upload: okUpload, now: () => base })
      mockLocalUser('u2')
      await enqueue(item({ id: 'z', userId: 'u2', clientSubmissionId: 'csz' }))
      await runQueueOnce({ upload: okUpload, now: () => base })
      expect(sentIds(log)).toEqual(['a', 'z'])
    })
  })
})

describe('run-queue: the throttle survives queue writes that do not stick (R6-F1)', () => {
  const base = Date.now()
  const TEN_MIN = 10 * 60 * 1000
  const writesFail = () => {
    vi.mocked(idbPut).mockImplementation(async () => false)
    vi.mocked(idbTransaction).mockImplementation((async (_stores: unknown, _work: unknown, mode?: string) => (mode === 'readonly' ? realPut.tx!(_stores, _work, mode) : undefined)) as never)
  }
  const restoreWrites = () => {
    vi.mocked(idbPut).mockImplementation((store: string, value: unknown) => realPut.fn!(store, value))
    vi.mocked(idbTransaction).mockImplementation(((...a: unknown[]) => realPut.tx!(...a)) as never)
  }
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
    restoreWrites()
    // With writes failing a claim cannot persist; an unpersisted claim is dispatched only under a granted Web Lock (R2-1).
    vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb({ name: DRAIN_LOCK_NAME }) } })
  })
  afterEach(() => { restoreWrites(); vi.unstubAllGlobals() })

  /** Plays the QueueRunner: drain, then drain again at the reported recheckAt, for ten fake minutes. */
  async function playRunner(onTick?: (clock: number) => void): Promise<void> {
    let clock = base
    while (clock <= base + TEN_MIN) {
      onTick?.(clock)
      const res = await runQueueOnce({ upload: okUpload, now: () => clock })
      if (res.recheckAt === null) return
      expect(res.recheckAt).toBeGreaterThan(clock)
      clock = res.recheckAt
    }
  }

  it('Sequence A: a transient failure whose stamps never stick still follows the backoff curve, not once a second', async () => {
    const sentAt: number[] = []
    let clock = base
    registerQueueHandler('f1', async () => { sentAt.push(clock); return { ok: false as const, error: 'rate limit', transient: true as const } })
    await enqueue(item({ id: 'a' }))
    writesFail()
    await playRunnerTracking((c) => { clock = c })
    expect(sentAt.length).toBeGreaterThanOrEqual(5)
    expect(sentAt.length).toBeLessThanOrEqual(12)
    // Gaps follow backoffMs(1), backoffMs(2), ... (capped), never the 1 s floor.
    for (let i = 1; i < sentAt.length; i++) expect(sentAt[i] - sentAt[i - 1]).toBeGreaterThanOrEqual(backoffMs(i))
    expect((await idbGet<QueueItem>('queue', 'a'))).toMatchObject({ status: 'pending', attempts: 0 }) // the stored row really never changed
  })

  async function playRunnerTracking(tick: (clock: number) => void) { await playRunner(tick) }

  it('Sequence B: an expired sending row whose reclaim write fails is reclaimed at most every 30 s', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await idbPut('queue', {
      ...item({ id: 'a' }), v: 1, status: 'sending', attempts: 1, savedAt: base - 3_600_000,
      sendingAt: base - SENDING_LEASE_MS - 60_000, lastAttemptAt: base - SENDING_LEASE_MS - 60_000,
    })
    const putAt: number[] = []
    let clock = base
    writesFail()
    vi.mocked(idbPut).mockImplementation(async () => { putAt.push(clock); return false })
    vi.mocked(idbTransaction).mockImplementation((async (_s: unknown, _w: unknown, mode?: string) => {
      if (mode === 'readonly') return realPut.tx!(_s, _w, mode)
      putAt.push(clock); return undefined
    }) as never)
    await playRunnerTracking((c) => { clock = c })
    expect(putAt.length).toBeGreaterThanOrEqual(2)
    expect(putAt.length).toBeLessThanOrEqual(TEN_MIN / LOCK_HELD_RECHECK_MS + 1)
    for (let i = 1; i < putAt.length; i++) expect(putAt[i] - putAt[i - 1]).toBeGreaterThanOrEqual(LOCK_HELD_RECHECK_MS)
  })

  it('the already-filed note toast fires once per row in this tab even when the note write never sticks', async () => {
    const note = 'Day-off already filed.'
    const h = vi.fn(async () => ({ ok: true as const, note }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    const onNote = vi.fn()
    writesFail()
    let clock = base
    let sends = 0
    while (clock <= base + TEN_MIN) {
      const res = await runQueueOnce({ upload: okUpload, onNote, now: () => clock })
      sends = h.mock.calls.length
      if (res.recheckAt === null) break
      clock = res.recheckAt
    }
    expect(sends).toBeGreaterThan(1) // the row was replayed again on schedule...
    expect(sends).toBeLessThanOrEqual(12)
    expect(onNote).toHaveBeenCalledOnce() // ...but announced once
  })

  it('the per-tab memory is pruned when rows leave the queue (or stop waiting)', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true as const }))
    await enqueue(item({ id: 'a' }))
    await enqueue(item({ id: 'b' }))
    await runQueueOnce({ upload: okUpload, now: () => base })
    expect(_runQueueMemorySizeForTests()).toBe(2)
    const { dequeue } = await import('@/lib/offline/queue')
    await dequeue('a')
    await setRowFailed('b', 'gave up')
    await runQueueOnce({ upload: okUpload, now: () => base + 1 })
    expect(_runQueueMemorySizeForTests()).toBe(0)
  })

  it('R7-B1: one failed queue read (aborted transaction) does not wipe the throttle: the next send still waits for its backoff', async () => {
    const h = vi.fn(async () => ({ ok: false as const, error: 'rate limit', transient: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ id: 'a' }))
    writesFail()
    await runQueueOnce({ upload: okUpload, now: () => base })
    expect(h).toHaveBeenCalledTimes(1)
    const restore = abortNextReads(1) // the first read of the next call fails (an aborted transaction)
    await runQueueOnce({ upload: okUpload, now: () => base + 10 })
    restore()
    const res = await runQueueOnce({ upload: okUpload, now: () => base + 20 })
    expect(h).toHaveBeenCalledTimes(1) // still inside backoffMs(1); the bug put it back on the 1 s floor
    expect(res.recheckAt).toBe(base + backoffMs(1))
  })

  it('R7-B1: one failed queue read does not repeat the already-filed note toast', async () => {
    registerQueueHandler('f1', vi.fn(async () => ({ ok: true as const, note: 'Day-off already filed.' })))
    await enqueue(item({ id: 'a' }))
    const onNote = vi.fn()
    writesFail()
    await runQueueOnce({ upload: okUpload, onNote, now: () => base })
    expect(onNote).toHaveBeenCalledOnce()
    const restore = abortNextReads(1)
    await runQueueOnce({ upload: okUpload, onNote, now: () => base + 10 })
    restore()
    await runQueueOnce({ upload: okUpload, onNote, now: () => base + 5 * 60_000 })
    expect(onNote).toHaveBeenCalledOnce()
  })

  it('with writes that stick, behaviour is unchanged: the stored schedule and the memory agree', async () => {
    const sentAt: number[] = []
    let clock = base
    registerQueueHandler('f1', async () => { sentAt.push(clock); return { ok: false as const, error: 'x', transient: true as const } })
    await enqueue(item({ id: 'a' }))
    await playRunnerTracking((c) => { clock = c })
    expect(sentAt.slice(0, 4).map((t, i) => (i === 0 ? 0 : t - sentAt[i - 1]))).toEqual([0, backoffMs(1), backoffMs(2), backoffMs(3)])
  })

  // #2491. Catches: a rate-limited send whose bump write does not stick losing the server's deadline, so the throttle falls back to the
  // 5-minute backoff curve and spends the 75/hr bucket again before the hour is up.
  it('#2491: the server deadline survives a bump write that does not stick: no second send before it', async () => {
    const THIRTY_MIN = 30 * 60_000
    const sentAt: number[] = []
    let clock = base
    registerQueueHandler('f1', async () => { sentAt.push(clock); return { ok: false as const, error: 'rate limit', transient: true as const, retryAfterMs: THIRTY_MIN } })
    await enqueue(item({ id: 'a' }))
    writesFail()
    while (clock <= base + THIRTY_MIN + 5 * 60_000) {
      const res = await runQueueOnce({ upload: okUpload, now: () => clock })
      if (res.recheckAt === null) break
      clock = res.recheckAt
    }
    expect(sentAt[0]).toBe(base)
    expect(sentAt[1]).toBeGreaterThanOrEqual(base + THIRTY_MIN)
    expect(sentAt.length).toBe(2)
  })
})

describe('run-queue: a failed queue read never cancels the re-check (#1880)', () => {
  const base = Date.now()
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
  })
  afterEach(() => { vi.restoreAllMocks() })

  it("the drain's final read aborts while a row is backing off: the re-check is the slow 30 s one, not null", async () => {
    let restore = () => {}
    registerQueueHandler('f1', async () => {
      restore = abortNextReads(2) // the pass-loop read and the final read both fail
      return { ok: false as const, error: 'rate limit', transient: true as const }
    })
    await enqueue(item({ id: 'a' }))
    const res = await runQueueOnce({ upload: okUpload, now: () => base })
    restore()
    expect(res).toEqual({ ran: true, recheckAt: base + LOCK_HELD_RECHECK_MS })
    // the row itself is untouched and waiting: a later successful read still schedules its backoff end
    const next = await runQueueOnce({ upload: okUpload, now: () => base + 10 })
    expect(next.recheckAt).toBe(base + backoffMs(1))
  })

  it('a skipped call whose read fails also reports the slow re-check', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    registerQueueHandler('f1', async () => { await gate; return { ok: true as const } })
    await enqueue(item({ id: 'a' }))
    const first = runQueueOnce({ upload: okUpload, now: () => base })
    await vi.waitFor(async () => expect((await idbGet<QueueItem>('queue', 'a'))?.status).toBe('sending'))
    const restore = abortNextReads(1)
    const skipped = await runQueueOnce({ upload: okUpload, now: () => base + 5 })
    restore()
    release(); await first
    expect(skipped).toEqual({ ran: false, recheckAt: base + 5 + LOCK_HELD_RECHECK_MS })
  })

  it('IndexedDB unavailable (the database cannot open): a failed open is retried by the next call, so the re-check is the slow 30 s one, not null', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true as const }))
    await enqueue(item({ id: 'a' }))
    _resetOfflineDBForTests()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new Error('blocked') })
    expect(await runQueueOnce({ upload: okUpload, now: () => base })).toEqual({ ran: true, recheckAt: base + LOCK_HELD_RECHECK_MS })
  })

  it('a one-off failed reopen does not stop the drain: the slow re-check fires, the open is retried and the row is sent (#1982 R1-F1)', async () => {
    const sent: string[] = []
    registerQueueHandler('f1', async () => { sent.push('x'); return { ok: true as const } })
    await enqueue(item({ id: 'a' }))
    const db = await openOfflineDB()
    db!.close() // dead connection: the next transaction throws InvalidStateError and the reopen is attempted
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('x', 'UnknownError') }) // the store is in trouble for this whole drain
    const first = await runQueueOnce({ upload: okUpload, now: () => base })
    expect(first.recheckAt).toBe(base + LOCK_HELD_RECHECK_MS) // not null: nothing else would look again
    expect(sent).toEqual([])
    open.mockRestore() // storage works again by the next look
    const second = await runQueueOnce({ upload: okUpload, now: () => base + LOCK_HELD_RECHECK_MS })
    expect(sent).toEqual(['x'])
    expect(second.recheckAt).toBeNull()
  })

  it('a failed read does not prune the per-tab memory; a successful read of an empty queue does', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true as const }))
    await enqueue(item({ id: 'a' }))
    await runQueueOnce({ upload: okUpload, now: () => base })
    expect(_runQueueMemorySizeForTests()).toBe(1)
    const { dequeue } = await import('@/lib/offline/queue')
    await dequeue('a') // the queue is now genuinely empty
    const restore = abortNextReads(100) // every read of this call fails
    await runQueueOnce({ upload: okUpload, now: () => base + 1 })
    restore()
    expect(_runQueueMemorySizeForTests()).toBe(1) // a failed read is not "the row is gone"
    await runQueueOnce({ upload: okUpload, now: () => base + 2 }) // a successful read of the empty queue
    expect(_runQueueMemorySizeForTests()).toBe(0)
  })
})

// Fable F1 (P0): the replay server action files under whatever cookie is sent at that moment, so the
// runner re-reads the cookie before EACH item and again just before the handler; it never trusts a
// user id captured earlier.
describe('run-queue: gated replay (F1)', () => {
  const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }
  const statusOf = async (id: string) => (await listQueue()).find((r) => r.id === id)

  beforeEach(async () => {
    mockLocalUser('A')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
  })
  afterEach(() => resetSignedOutLatchForTests())

  it('cookie becomes B between item 1 and item 2 -> item 2 not sent, still pending and untouched', async () => {
    const h: QueueHandler = vi.fn(async () => { mockLocalUser('B'); return { ok: true as const } })
    registerQueueHandler('f1', h)
    await enqueue(item({ userId: 'A', id: 'one' }))
    await enqueue(item({ userId: 'A', id: 'two', pendingPhotos: [photo] }))
    const upload = vi.fn(async () => ({ ok: true as const, url: 'https://x/p.jpg' }))
    await runQueueOnce({ upload })
    expect(upload).not.toHaveBeenCalled() // checked before the item is even started, not only before the handler
    expect(h).toHaveBeenCalledTimes(1)
    expect(await statusOf('one')).toBeUndefined()
    expect(await statusOf('two')).toMatchObject({ status: 'pending', attempts: 0 })
  })

  it("cookie becomes B during item 1's photo upload -> handler not called, item pending and untouched", async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const swapping = vi.fn(async () => { mockLocalUser('B'); return { ok: true as const, url: 'https://x/p.jpg' } })
    await enqueue(item({ userId: 'A', id: 'one', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: swapping })
    expect(h).not.toHaveBeenCalled()
    expect(await statusOf('one')).toMatchObject({ status: 'pending', attempts: 0 })
    // and when A is back, it goes
    mockLocalUser('A')
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledTimes(1)
  })

  it("cookie B at drain start with A's items -> zero handler calls", async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ userId: 'A', id: 'one' }))
    mockLocalUser('B')
    await runQueueOnce({ upload: okUpload })
    expect(h).not.toHaveBeenCalled()
    expect(await statusOf('one')).toMatchObject({ status: 'pending', attempts: 0 })
  })

  it('unknown -> zero', async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ userId: 'A', id: 'one' }))
    mockLocalUser({ kind: 'unknown' })
    await runQueueOnce({ upload: okUpload })
    expect(h).not.toHaveBeenCalled()
  })

  it('signed-out -> zero', async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ userId: 'A', id: 'one' }))
    mockLocalUser({ kind: 'signed-out' })
    await runQueueOnce({ upload: okUpload })
    expect(h).not.toHaveBeenCalled()
  })

  it('latched (sign-out in progress) -> zero', async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ userId: 'A', id: 'one' }))
    markSignedOutLatch('A', null, 'a1')
    await runQueueOnce({ upload: okUpload })
    expect(h).not.toHaveBeenCalled()
    expect(await statusOf('one')).toMatchObject({ status: 'pending', attempts: 0 })
  })

  it('latched just before the handler (after the photo upload) -> handler not called, item pending', async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const latching = vi.fn(async () => { markSignedOutLatch('A', null, 'a1'); return { ok: true as const, url: 'https://x/p.jpg' } })
    await enqueue(item({ userId: 'A', id: 'one', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: latching })
    expect(h).not.toHaveBeenCalled()
    expect(await statusOf('one')).toMatchObject({ status: 'pending', attempts: 0 })
  })

  it("replays only the cookie user's items, and B's own items still go under cookie B", async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(item({ userId: 'A', id: 'a1' }))
    mockLocalUser('B')
    await enqueue(item({ id: 'b1', userId: 'B' }))
    await runQueueOnce({ upload: okUpload })
    expect(h).toHaveBeenCalledTimes(1)
    expect((h as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ id: 'b1', userId: 'B' })
    expect((await listQueue()).map((r) => r.id)).toEqual(['a1'])
  })
})

// Fable F13: a successful replay clears only the item's OWN account's draft for that form.
describe('run-queue: draft clear is account-scoped (F13)', () => {
  beforeEach(async () => {
    clearDraftsByPrefix(DRAFT_PREFIX); window.localStorage.clear(); mockLocalUser('B')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
  })

  // Rows put straight into the queue carry no draft copy, like rows saved by the older app: they keep the whole-family clear.
  it("B's successful replay leaves A's draft for the same form", async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    writeDraft(draftKey('f1', 'A'), { x: 'a' }, Date.now())
    writeDraft(draftKey('f1', 'B'), { x: 'b' }, Date.now())
    writeDraft(draftKey('f1', 'B', 'rec1'), { x: 'b2' }, Date.now())
    writeDraft(draftKey('f2', 'B'), { x: 'other form' }, Date.now())
    await enqueue(item({ id: 'one', userId: 'B' }))
    await runQueueOnce({ upload: okUpload })
    expect(window.localStorage.getItem(draftKey('f1', 'A'))).not.toBeNull()
    expect(window.localStorage.getItem(draftKey('f1', 'B'))).toBeNull()
    expect(window.localStorage.getItem(draftKey('f1', 'B', 'rec1'))).toBeNull()
    expect(window.localStorage.getItem(draftKey('f2', 'B'))).not.toBeNull()
  })

  // #759: the report's own draft expired after 7 days, so a draft found when an old report is sent at last is a newer, unsent one.
  it('a report saved over 14 days ago and sent after Retry leaves a draft written today (#759)', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    await idbPut('queue', { ...item({ id: 'old', userId: 'B' }), v: 1, status: 'failed', attempts: 1, savedAt: Date.now() - STALE_MS - 60_000 })
    writeDraft(draftKey('f1', 'B'), { x: 'new' }, Date.now())
    writeDraft(`${draftKey('f1', 'B')}:photos`, { urls: ['new'] }, Date.now())
    expect(await retryFailed('old')).toBe('applied')
    await runQueueOnce({ upload: okUpload })
    expect(await listQueue()).toEqual([])
    expect(window.localStorage.getItem(draftKey('f1', 'B'))).not.toBeNull()
    expect(window.localStorage.getItem(`${draftKey('f1', 'B')}:photos`)).not.toBeNull()
  })

  // Queued as a Submit does it, so the row holds whatever the app stores for a queued report: offline, or (`dropped`) an
  // online save that loses the network.
  async function queueFromForm(dropped?: Pick<SubmitWithOfflineFallbackOpts, 'online' | 'flushDraft'>): Promise<void> {
    const online = (value: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, value })
    online(dropped !== undefined)
    await submitWithOfflineFallback({
      formId: 'f1', userId: 'B', clientSubmissionId: 'cs1', online: async () => {}, ...dropped,
      buildQueueItem: () => item({ userId: 'B' }), hasPendingUpload: false, hasUploadError: false,
    })
    online(true)
  }

  // #776: a guard saves a report with no signal and starts a second one; sending the first must not wipe the second.
  it('a good send leaves a newer half-typed draft of the same form', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    writeDraft(draftKey('f1', 'B'), { who_text: 'first report' }, Date.now())
    await queueFromForm()
    writeDraft(draftKey('f1', 'B'), { who_text: 'second, half typed' }, Date.now())
    await runQueueOnce({ upload: okUpload })
    expect(await listQueue()).toEqual([])
    expect(window.localStorage.getItem(draftKey('f1', 'B')) ?? '').toContain('second, half typed')
  })

  // The other side of #776: a sent report left as a draft gets filed twice; a photo added since must not go with it.
  it('a good send clears the sent draft and photos, an autosave rewrite included, and keeps a sub-key changed or made since', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const main = draftKey('f1', 'B')
    writeDraft(main, { who_text: 'first report' }, Date.now() - 60_000)
    writeDraft(`${main}:photos`, { urls: ['sent'] }, Date.now())
    writeDraft(`${main}:cctv`, { urls: ['sent-cctv'] }, Date.now())
    await queueFromForm()
    writeDraft(main, { who_text: 'first report' }, Date.now())
    writeDraft(`${main}:cctv`, { urls: ['sent-cctv', 'added'] }, Date.now())
    writeDraft(`${main}:videos`, { urls: ['new'] }, Date.now())
    await runQueueOnce({ upload: okUpload })
    expect(window.localStorage.getItem(main)).toBeNull()
    expect(window.localStorage.getItem(`${main}:photos`)).toBeNull()
    expect(window.localStorage.getItem(`${main}:cctv`)).not.toBeNull()
    expect(window.localStorage.getItem(`${main}:videos`)).not.toBeNull()
  })

  // #776: the fields stay editable while the online save is pending; what is typed then was never sent. The copy is what stood
  // at Submit (an autosave still waiting then included, or the sent report comes back as an unsent one).
  it.each([
    ['autosaved during the save', true],
    ['its autosave still waiting when the save drops', false],
  ])('an edit typed during a pending save that drops stays as the draft after the replay (%s)', async (_label, fired) => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const main = draftKey('f1', 'B')
    let waiting: string | null = 'Gate 9' // typed just before Submit, its autosave not yet run
    const flushDraft = () => { if (waiting !== null) writeDraft(main, { post: waiting }, Date.now()); waiting = null }
    const autosaveTimer = flushDraft
    await queueFromForm({
      flushDraft,
      online: async () => { waiting = 'Gate 10'; if (fired) autosaveTimer(); throw new TypeError('Failed to fetch') },
    })
    expect((await listQueue())[0].draftCopy).toEqual({ [main]: '{"post":"Gate 9"}' })
    await runQueueOnce({ upload: okUpload })
    expect(await listQueue()).toEqual([])
    expect(window.localStorage.getItem(main) ?? '').toContain('Gate 10')
  })

  // #776: the fields stay editable while the report is being written to the phone, and the queued screen drops a waiting autosave.
  it('an edit typed while the report is being stored stays as the draft', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const main = draftKey('f1', 'B')
    let waiting: string | null = 'Gate 9'
    const flushDraft = () => { if (waiting !== null) writeDraft(main, { post: waiting }, Date.now()); waiting = null }
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    const queued = submitWithOfflineFallback({
      formId: 'f1', userId: 'B', clientSubmissionId: 'cs1', online: async () => {}, flushDraft,
      buildQueueItem: () => item({ userId: 'B' }), hasPendingUpload: false, hasUploadError: false,
    })
    waiting = 'Gate 10' // typed after the call, while the row is still being written
    await queued
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    expect((await listQueue())[0].draftCopy).toEqual({ [main]: '{"post":"Gate 9"}' })
    expect(window.localStorage.getItem(main) ?? '').toContain('Gate 10')
    await runQueueOnce({ upload: okUpload })
    expect(window.localStorage.getItem(main) ?? '').toContain('Gate 10')
  })

  // #776: the text on screen at Submit travels in the report, so it must not replace what another tab holds in the shared slot,
  // neither at the flush nor 500 ms later from the autosave that was still waiting.
  it('a report queued while another tab holds the draft slot leaves that tab\'s text, before and after the send', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const main = draftKey('f1', 'B')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const form = renderHook(({ value }) => useControlledDraft(value, { storageKey: main }), { initialProps: { value: { post: '' } } })
      form.rerender({ value: { post: 'this tab' } }) // its autosave is now waiting
      window.localStorage.setItem(main, JSON.stringify({ v: 1, savedAt: Date.now(), data: { post: 'other tab' } }))
      await queueFromForm({ flushDraft: form.result.current.flush, online: async () => { throw new TypeError('Failed to fetch') } })
      vi.advanceTimersByTime(600)
      expect(window.localStorage.getItem(main) ?? '').toContain('other tab')
      form.unmount()
    } finally { vi.useRealTimers() }
    expect((await listQueue())[0].draftCopy).toEqual({ [main]: '{"post":"this tab"}' })
    await runQueueOnce({ upload: okUpload })
    expect(await listQueue()).toEqual([])
    expect(window.localStorage.getItem(main) ?? '').toContain('other tab')
  })

  // #776: every tab shares one draft slot. What another tab typed into it was never part of this report.
  it('a good send leaves the draft another tab wrote into the shared slot before this report was queued', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const main = draftKey('f1', 'B')
    writeDraft(main, { who_text: 'this tab' }, Date.now())
    window.localStorage.setItem(main, JSON.stringify({ v: 1, savedAt: Date.now(), data: { who_text: 'other tab' } }))
    await queueFromForm()
    await runQueueOnce({ upload: okUpload })
    expect(window.localStorage.getItem(main) ?? '').toContain('other tab')
  })

  // #776: a row queued while storage refused reads must not be taken for the older app's and wipe the whole draft family.
  it('a report queued when no draft could be read clears nothing when it is sent', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    try { await queueFromForm() } finally { spy.mockRestore() }
    writeDraft(draftKey('f1', 'B'), { who_text: 'second' }, Date.now())
    await runQueueOnce({ upload: okUpload })
    expect(await listQueue()).toEqual([])
    expect(window.localStorage.getItem(draftKey('f1', 'B'))).not.toBeNull()
  })

  // The sent report's own draft expired after 7 days: the same text found later was typed again for a new report.
  it('a report with a draft copy sent after 7 days leaves a draft holding the same text', async () => {
    registerQueueHandler('f1', async () => ({ ok: true }))
    writeDraft(draftKey('f1', 'B'), { otherCity: 'Synthetic City' }, Date.now())
    await queueFromForm()
    await runQueueOnce({ upload: okUpload, now: () => Date.now() + DEFAULT_TTL_MS + 60_000 })
    expect(await listQueue()).toEqual([])
    expect(window.localStorage.getItem(draftKey('f1', 'B'))).not.toBeNull()
  })
})

// Merge of the sending lease (#1863) with account-owned queue data (#1838): reclaim, scheduling and the
// pre-handler release only ever touch the account the cookie names right now.
describe('run-queue: lease, reclaim and re-check are account-scoped', () => {
  const T0 = Date.now() - 60 * 60 * 1000
  const expired = (id: string, userId: string): QueueItem => ({
    ...item({ id, userId }), v: 1, status: 'sending', attempts: 0, savedAt: T0, sendingAt: T0,
  } as QueueItem)
  const photo: PendingPhoto = { field: 'photo_url', multiple: false, bucket: 'photos', folder: 'uir', name: 'p.jpg', blob: new Blob(['x']) }

  beforeEach(async () => {
    mockLocalUser('A')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
  })
  afterEach(() => resetSignedOutLatchForTests())

  it("an expired sending row of another account is neither reclaimed nor scheduled for under cookie A", async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await idbPut('queue', expired('b1', 'B'))
    const res = await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(h).not.toHaveBeenCalled()
    expect(res.recheckAt).toBeNull()
    expect(await idbGet<QueueItem>('queue', 'b1')).toMatchObject({ status: 'sending', attempts: 0, sendingAt: T0 })
  })

  it('with nobody signed in, an expired sending row is left alone and nothing is scheduled', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await idbPut('queue', expired('a1', 'A'))
    mockLocalUser({ kind: 'signed-out' })
    const res = await runQueueOnce({ upload: okUpload, now: () => T0 + SENDING_LEASE_MS + 1 })
    expect(res).toEqual({ ran: true, recheckAt: null })
    expect(await idbGet<QueueItem>('queue', 'a1')).toMatchObject({ status: 'sending', attempts: 0, sendingAt: T0 })
  })

  it('a skipped drain reports the schedule for the cookie account only', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await idbPut('queue', expired('b1', 'B'))
    await idbPut('queue', { ...expired('a1', 'A'), sendingAt: Date.now() - 1_000 })
    const t = Date.now()
    const res = await runQueueOnce({ upload: okUpload, now: () => t }) // drains: a1's lease is fresh, so it is skipped
    expect(res.recheckAt).not.toBeNull()
    expect(res.recheckAt!).toBeLessThanOrEqual(t + SENDING_LEASE_MS) // a1's lease end, not b1's long-expired row
  })

  it('the cookie changing just before the handler hands the row back as it was: no attempt, no lease stamp, no backoff memory', async () => {
    const h: QueueHandler = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    const swapping = vi.fn(async () => { mockLocalUser('B'); return { ok: true as const, url: 'https://x/p.jpg' } })
    await enqueue(item({ userId: 'A', id: 'one', pendingPhotos: [photo] }))
    await runQueueOnce({ upload: swapping })
    const row = await idbGet<QueueItem>('queue', 'one')
    expect(row).toMatchObject({ status: 'pending', attempts: 0 })
    expect(row!.sendingAt).toBeUndefined()
    expect(_runQueueMemorySizeForTests()).toBe(0)
    mockLocalUser('A')
    await runQueueOnce({ upload: okUpload }) // eligible at once: not held back by a pre-recorded attempt
    expect(h).toHaveBeenCalledTimes(1)
  })
})
