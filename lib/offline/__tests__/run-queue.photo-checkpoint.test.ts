/**
 * @vitest-environment jsdom
 */
// #1878: a photo that already uploaded is never uploaded again. Checkpoints live on pendingPhotos[i]
// ({ uploadedUrl, uploadedAt }), written in one fenced transaction; this tab also remembers one whose write did not stick.
// Everything runs through the real idbTransaction helpers over fake-indexeddb; a failing write is an aborted transaction.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { runQueueOnce, backoffMs, DRAIN_LOCK_NAME, _resetRunQueueMemoryForTests, _runQueueMemorySizeForTests } from '@/lib/offline/run-queue'
import {
  enqueue, listQueue, checkpointPhoto, checkpointUsable, CHECKPOINT_MAX_AGE_MS, type QueueItem, type PendingPhoto,
} from '@/lib/offline/queue'
import { registerQueueHandler, _clearHandlersForTests } from '@/lib/offline/queue-handlers'
import { idbClear, idbGet, idbPut, idbTransaction, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { mockLocalUser } from './helpers/local-user'

const realTx = vi.hoisted(() => ({ fn: null as null | ((...a: unknown[]) => Promise<unknown>) }))
vi.mock('@/lib/offline/idb', async (orig) => {
  const actual = await orig<typeof import('@/lib/offline/idb')>()
  realTx.fn = actual.idbTransaction as never
  return { ...actual, idbTransaction: vi.fn((...a: unknown[]) => realTx.fn!(...a)) }
})
vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())

const DAY = 24 * 60 * 60 * 1000
const base = Date.now()

function photo(name = 'p.jpg', content = 'x', over: Partial<PendingPhoto> = {}): PendingPhoto {
  return { field: 'photo_urls', multiple: true, bucket: 'photos', folder: 'uir', name, blob: new Blob([content]), ...over }
}
function newRow(id: string, pendingPhotos: PendingPhoto[], over: Partial<Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>> = {}) {
  return { id, formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${id}`, kind: 'formdata' as const, payload: [['a', 'b']] as Array<[string, string]>, doneUrls: [], pendingPhotos, label: 'L', ...over }
}

/** An upload double that hands out a distinct URL per call and records the order. */
function counterUpload() {
  let n = 0
  return vi.fn(async (_f: File, _o: unknown) => ({ ok: true as const, url: `https://x/${++n}.jpg` }))
}

/** Make the next `count` write transactions abort (a storage error); reads and later writes work. */
function failNextWrites(count: number) {
  let left = count
  vi.mocked(idbTransaction).mockImplementation((async (stores: unknown, work: unknown, mode?: string) => {
    if (mode !== 'readonly' && left > 0) { left--; return undefined }
    return realTx.fn!(stores, work, mode)
  }) as never)
}
const restoreWrites = () => vi.mocked(idbTransaction).mockImplementation(((...a: unknown[]) => realTx.fn!(...a)) as never)

describe('run-queue: photo checkpoints (#1878)', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    restoreWrites()
  })
  afterEach(() => { restoreWrites(); vi.unstubAllGlobals() })

  it('a retry after a transient send failure uploads nothing and sends the same URLs in the same order', async () => {
    const seen: Record<string, string[]>[] = []
    let first = true
    registerQueueHandler('f1', async (_i, urls) => {
      seen.push(urls)
      if (first) { first = false; return { ok: false as const, error: 'rate limit', transient: true as const } }
      return { ok: true as const }
    })
    await enqueue(newRow('a', [photo('1.jpg', '1'), photo('2.jpg', '2'), photo('3.jpg', '3')]))
    const upload = counterUpload()
    await runQueueOnce({ upload, now: () => base })
    expect(upload).toHaveBeenCalledTimes(3)
    expect((await idbGet<QueueItem>('queue', 'a'))!.pendingPhotos.map((p) => p.uploadedUrl)).toEqual(['https://x/1.jpg', 'https://x/2.jpg', 'https://x/3.jpg'])
    await runQueueOnce({ upload, now: () => base + backoffMs(1) + 1 })
    expect(upload).toHaveBeenCalledTimes(3) // nothing uploaded again
    expect(seen[1]).toEqual(seen[0])
    expect(seen[1]).toEqual({ photo_urls: ['https://x/1.jpg', 'https://x/2.jpg', 'https://x/3.jpg'] })
    expect(await listQueue()).toEqual([])
  })

  it('when photo 2 fails to upload, the retry uploads only photos 2 and 3', async () => {
    const seen: Record<string, string[]>[] = []
    registerQueueHandler('f1', async (_i, urls) => { seen.push(urls); return { ok: true as const } })
    await enqueue(newRow('a', [photo('1.jpg', '1'), photo('2.jpg', '2'), photo('3.jpg', '3')]))
    let n = 0
    const upload = vi.fn(async () => (++n === 2 ? { ok: false as const, error: 'offline' } : { ok: true as const, url: `https://x/${n}.jpg` }))
    await runQueueOnce({ upload, now: () => base })
    expect(upload).toHaveBeenCalledTimes(2)
    expect(seen).toEqual([])
    await runQueueOnce({ upload, now: () => base + backoffMs(1) + 1 })
    expect(upload).toHaveBeenCalledTimes(4) // photos 2 and 3 only
    expect(seen).toEqual([{ photo_urls: ['https://x/1.jpg', 'https://x/3.jpg', 'https://x/4.jpg'] }]) // photo 1 reused, 2 and 3 new, in order
  })

  it('a pre-checkpoint (legacy) row uploads its photos', async () => {
    const seen: Record<string, string[]>[] = []
    registerQueueHandler('f1', async (_i, urls) => { seen.push(urls); return { ok: true as const } })
    await idbPut('queue', { ...newRow('legacy', [photo('1.jpg'), photo('2.jpg', 'y')]), v: 1, status: 'pending', attempts: 0, savedAt: base - 1000 })
    const upload = counterUpload()
    await runQueueOnce({ upload, now: () => base })
    expect(upload).toHaveBeenCalledTimes(2)
    expect(seen[0]).toEqual({ photo_urls: ['https://x/1.jpg', 'https://x/2.jpg'] })
  })

  it('two distinct blobs with the same field and file name: the first checkpoint fails (kept in memory), the second sticks; the retry uploads nothing and sends both in order', async () => {
    const seen: Record<string, string[]>[] = []
    let first = true
    registerQueueHandler('f1', async (_i, urls) => {
      seen.push(urls)
      if (first) { first = false; return { ok: false as const, error: 'rate limit', transient: true as const } }
      return { ok: true as const }
    })
    await enqueue(newRow('a', [photo('image.jpg', 'one'), photo('image.jpg', 'two')]))
    let n = 0
    const upload = vi.fn(async () => {
      n++
      if (n === 1) failNextWrites(1) // the checkpoint transaction right after this upload aborts
      return { ok: true as const, url: `https://x/${n}.jpg` }
    })
    await runQueueOnce({ upload, now: () => base })
    const stored = (await idbGet<QueueItem>('queue', 'a'))!.pendingPhotos
    expect(stored.map((p) => p.uploadedUrl)).toEqual([undefined, 'https://x/2.jpg']) // only the second stuck
    await runQueueOnce({ upload, now: () => base + backoffMs(1) + 1 })
    expect(upload).toHaveBeenCalledTimes(2) // nothing uploaded again
    expect(seen[1]).toEqual({ photo_urls: ['https://x/1.jpg', 'https://x/2.jpg'] })
  })

  it('an applied terminal outcome clears the in-memory checkpoints; a note keeps only the noted marker', async () => {
    registerQueueHandler('f1', async () => ({ ok: true as const }))
    await enqueue(newRow('a', [photo()]))
    const upload = vi.fn(async () => { failNextWrites(1); return { ok: true as const, url: 'https://x/1.jpg' } })
    await runQueueOnce({ upload, now: () => base })
    expect(await listQueue()).toEqual([])
    expect(_runQueueMemorySizeForTests()).toBe(0)

    _clearHandlersForTests()
    registerQueueHandler('f1', async () => ({ ok: true as const, note: 'Already filed.' }))
    await enqueue(newRow('b', [photo()], { clientSubmissionId: 'cs-b' }))
    await runQueueOnce({ upload, now: () => base })
    expect(await listQueue()).toMatchObject([{ id: 'b', status: 'noted' }])
    expect(_runQueueMemorySizeForTests()).toBe(1) // notedAnnounced only: attempt and photo memory are gone
  })

  it('the memory is also dropped when a successful read shows the row left the waiting set', async () => {
    registerQueueHandler('f1', async () => ({ ok: false as const, error: 'x', transient: true as const }))
    await enqueue(newRow('a', [photo()]))
    const upload = vi.fn(async () => { failNextWrites(1); return { ok: true as const, url: 'https://x/1.jpg' } })
    await runQueueOnce({ upload, now: () => base })
    expect(_runQueueMemorySizeForTests()).toBe(2) // attempt + uploaded photo
    const { dequeue } = await import('@/lib/offline/queue')
    await dequeue('a')
    await runQueueOnce({ upload, now: () => base + 1 })
    expect(_runQueueMemorySizeForTests()).toBe(0)
  })

  describe('age rule (F-5)', () => {
    async function rowWithCheckpoint(at: number) {
      await idbPut('queue', {
        ...newRow('a', [{ ...photo(), uploadedUrl: 'https://x/old.jpg', uploadedAt: at }]), v: 1, status: 'pending', attempts: 0, savedAt: base - 1000,
      })
    }
    const seenUrls: Record<string, string[]>[] = []
    beforeEach(() => { seenUrls.length = 0; registerQueueHandler('f1', async (_i, urls) => { seenUrls.push(urls); return { ok: false as const, error: 'x', transient: true as const } }) })

    it('a 6-day-old checkpoint uploads again from the kept blob and overwrites the checkpoint', async () => {
      await rowWithCheckpoint(base - 6 * DAY)
      const upload = counterUpload()
      await runQueueOnce({ upload, now: () => base })
      expect(upload).toHaveBeenCalledTimes(1)
      expect(seenUrls[0]).toEqual({ photo_urls: ['https://x/1.jpg'] })
      expect((await idbGet<QueueItem>('queue', 'a'))!.pendingPhotos[0]).toMatchObject({ uploadedUrl: 'https://x/1.jpg', uploadedAt: base })
    })

    it('a checkpoint dated in the future uploads again', async () => {
      await rowWithCheckpoint(base + 60_000)
      const upload = counterUpload()
      await runQueueOnce({ upload, now: () => base })
      expect(upload).toHaveBeenCalledTimes(1)
      expect(seenUrls[0]).toEqual({ photo_urls: ['https://x/1.jpg'] })
    })

    it('a 1-day-old checkpoint is reused', async () => {
      await rowWithCheckpoint(base - DAY)
      const upload = counterUpload()
      await runQueueOnce({ upload, now: () => base })
      expect(upload).not.toHaveBeenCalled()
      expect(seenUrls[0]).toEqual({ photo_urls: ['https://x/old.jpg'] })
    })

    it('checkpointUsable: exactly at the limit is expired, a missing url or stamp is not uploaded', () => {
      expect(checkpointUsable(base - CHECKPOINT_MAX_AGE_MS, 'u', base)).toBe(false)
      expect(checkpointUsable(base - CHECKPOINT_MAX_AGE_MS + 1, 'u', base)).toBe(true)
      expect(checkpointUsable(undefined, 'u', base)).toBe(false)
      expect(checkpointUsable(base, undefined, base)).toBe(false)
    })
  })

  describe('checkpointPhoto transaction', () => {
    const fieldName = { field: 'photo_urls', name: 'p.jpg', count: 2 }
    beforeEach(async () => {
      await idbPut('queue', {
        ...newRow('a', [photo('p.jpg', '1'), photo('q.jpg', '2')]), v: 1, status: 'sending', attempts: 0, savedAt: base - 1000, sendingAt: base - 1000, sendToken: 'T',
      })
    })
    const noEpoch = () => false

    it('applies on the right token and shape, writes the checkpoint in place and restamps the lease', async () => {
      expect(await checkpointPhoto('a', 'T', noEpoch, 0, fieldName, 'https://x/1.jpg', base)).toBe('applied')
      const row = (await idbGet<QueueItem>('queue', 'a'))!
      expect(row.pendingPhotos[0]).toMatchObject({ name: 'p.jpg', uploadedUrl: 'https://x/1.jpg', uploadedAt: base })
      expect(row.pendingPhotos[1].uploadedUrl).toBeUndefined()
      expect(row.sendingAt).toBe(base)
    })

    it.each([
      ['another token', 'OTHER', 0, fieldName],
      ['a different photo count', 'T', 0, { ...fieldName, count: 3 }],
      ['a different file name', 'T', 0, { ...fieldName, name: 'other.jpg' }],
      ['a different field', 'T', 0, { ...fieldName, field: 'photo_url' }],
      ['an index past the end', 'T', 5, fieldName],
    ])('refuses (lost) and writes nothing on %s', async (_label, token, index, expectShape) => {
      const before = await idbGet<QueueItem>('queue', 'a')
      expect(await checkpointPhoto('a', token, noEpoch, index, expectShape, 'https://x/1.jpg', base)).toBe('lost')
      expect(await idbGet<QueueItem>('queue', 'a')).toEqual(before)
    })

    it('refuses a row that is no longer sending, or gone', async () => {
      expect(await checkpointPhoto('missing', 'T', noEpoch, 0, fieldName, 'u', base)).toBe('lost')
      const cur = (await idbGet<QueueItem>('queue', 'a'))!
      await idbPut('queue', { ...cur, status: 'pending', sendToken: undefined, sendingAt: undefined })
      expect(await checkpointPhoto('a', 'T', noEpoch, 0, fieldName, 'u', base)).toBe('lost')
    })

    it('a tokenless attempt is accepted only while its lock epoch is current', async () => {
      const cur = (await idbGet<QueueItem>('queue', 'a'))!
      await idbPut('queue', { ...cur, status: 'pending', sendToken: undefined, sendingAt: undefined })
      expect(await checkpointPhoto('a', null, noEpoch, 0, fieldName, 'u', base)).toBe('lost')
      expect(await checkpointPhoto('a', null, () => true, 0, fieldName, 'u', base)).toBe('applied')
      expect((await idbGet<QueueItem>('queue', 'a'))!.status).toBe('pending') // no lease stamped on a row that is not sending
      expect((await idbGet<QueueItem>('queue', 'a'))!.sendingAt).toBeUndefined()
    })

    it('answers failed when the transaction does not commit', async () => {
      failNextWrites(1)
      expect(await checkpointPhoto('a', 'T', noEpoch, 0, fieldName, 'u', base)).toBe('failed')
    })
  })

  describe('storage that never accepts a write (hard rule h11)', () => {
    it('claim, checkpoints and the note all fail: later passes wait for the backoff and no photo uploads twice', async () => {
      vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb({ name: DRAIN_LOCK_NAME }) } })
      const h = vi.fn(async () => ({ ok: true as const, note: 'Already filed.' }))
      registerQueueHandler('f1', h)
      await enqueue(newRow('a', [photo('1.jpg', '1'), photo('2.jpg', '2')]))
      const upload = counterUpload()
      vi.mocked(idbTransaction).mockImplementation((async (s: unknown, w: unknown, mode?: string) => (mode === 'readonly' ? realTx.fn!(s, w, mode) : undefined)) as never)
      let clock = base
      const sentAt: number[] = []
      while (clock <= base + 10 * 60 * 1000) {
        const before = h.mock.calls.length
        const res = await runQueueOnce({ upload, now: () => clock })
        if (h.mock.calls.length > before) sentAt.push(clock)
        if (res.recheckAt === null) break
        expect(res.recheckAt).toBeGreaterThan(clock)
        clock = res.recheckAt
      }
      expect(upload).toHaveBeenCalledTimes(2) // each photo once, never again
      expect(sentAt.length).toBeGreaterThan(1)
      expect(sentAt.length).toBeLessThanOrEqual(12) // on the backoff curve, not once a second
      for (let i = 1; i < sentAt.length; i++) expect(sentAt[i] - sentAt[i - 1]).toBeGreaterThanOrEqual(backoffMs(i))
      for (const call of h.mock.calls as unknown as Array<[unknown, Record<string, string[]>]>) expect(call[1]).toEqual({ photo_urls: ['https://x/1.jpg', 'https://x/2.jpg'] })
    })
  })
})

describe('run-queue: an account switch aborts the uploads of the row in progress', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    restoreWrites()
  })

  it('the cookie changes while a photo is uploading: the upload is aborted, the row is handed back untouched (no attempt) and the earlier photo stays checkpointed', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(newRow('a', [photo('1.jpg', '1'), photo('2.jpg', '2')]))
    let aborted = false
    let n = 0
    const upload = vi.fn((_f: File, o: { signal: AbortSignal }) => {
      n++
      if (n === 1) return Promise.resolve({ ok: true as const, url: 'https://x/1.jpg' })
      mockLocalUser('u2') // the account switches while photo 2 is on the wire
      return new Promise<{ ok: false; error: string }>((resolve) => {
        o.signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false, error: 'aborted' }) })
      })
    })
    await runQueueOnce({ upload: upload as never })
    expect(aborted).toBe(true)
    expect(h).not.toHaveBeenCalled()
    const row = (await idbGet<QueueItem>('queue', 'a'))!
    expect(row).toMatchObject({ status: 'pending', attempts: 0 })
    expect(row.sendToken).toBeUndefined()
    expect(row.pendingPhotos.map((p) => p.uploadedUrl)).toEqual(['https://x/1.jpg', undefined])
    // the owner comes back: only photo 2 uploads
    mockLocalUser('u1')
    const again = counterUpload()
    await runQueueOnce({ upload: again })
    expect(again).toHaveBeenCalledTimes(1)
    expect(h).toHaveBeenCalledTimes(1)
  })

  it('the cookie changes before the next photo starts: that upload never begins, the row is released with no attempt', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h)
    await enqueue(newRow('a', [photo('1.jpg', '1'), photo('2.jpg', '2')]))
    const upload = vi.fn(async () => { mockLocalUser('u2'); return { ok: true as const, url: 'https://x/1.jpg' } })
    await runQueueOnce({ upload })
    expect(upload).toHaveBeenCalledTimes(1)
    expect(h).not.toHaveBeenCalled()
    expect(await idbGet<QueueItem>('queue', 'a')).toMatchObject({ status: 'pending', attempts: 0 })
  })
})
