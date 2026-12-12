/**
 * @vitest-environment jsdom
 */
// A handler (server action) that never answers (offline outbox retry hardening, F-1/F-2/R-3). The runner stops waiting after
// HANDLER_TIMEOUT_MS, leaves the row 'sending' (its 5-minute lease is the hold), ends the drain, and while the abandoned call
// is unsettled makes no other handler call from this tab (Next runs a tab's server actions one at a time, so a second call
// would only queue behind it). The late answer goes through the same fenced completion as any other.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  runQueueOnce, LOCK_HELD_RECHECK_MS, HANDLER_TIMEOUT_MS, DRAIN_LOCK_NAME,
  _resetRunQueueMemoryForTests,
} from '@/lib/offline/run-queue'
import { enqueue, listQueue, SENDING_LEASE_MS, type QueueItem } from '@/lib/offline/queue'
import { registerQueueHandler, _clearHandlersForTests, type QueueHandler, type ReplayResult } from '@/lib/offline/queue-handlers'
import { makeSoundoffHandler } from '@/lib/offline/handlers/soundoff'
import { idbClear, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { mockLocalUser } from './helpers/local-user'
import { draftKey, writeDraft, readDraft } from '@/lib/forms/draft-storage'
vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())

type NewItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>
function item(over: Partial<NewItem> = {}): NewItem {
  const id = over.id ?? crypto.randomUUID()
  return {
    id, formId: over.formId ?? 'f1', userId: over.userId ?? 'u1', clientSubmissionId: over.clientSubmissionId ?? `cs-${id}`,
    kind: 'formdata', payload: over.payload ?? [['a', 'b']], doneUrls: [], pendingPhotos: [], label: 'L',
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
/** Let real (un-faked) async work such as fake-indexeddb run until `cond` holds. */
async function until(cond: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return
    await new Promise((r) => setImmediate(r))
  }
  throw new Error('until: condition never held')
}
const rowOf = async (id: string) => (await listQueue()).find((r) => r.id === id)

// The runner's own timer is real here (fake-indexeddb schedules on setTimeout in jsdom, so faking it would stall storage);
// a short deadline stands in for HANDLER_TIMEOUT_MS through the same dep the production default uses.
const SHORT_TIMEOUT = 40
const okUpload = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, url: 'https://x/p.jpg' }))
let clock = Date.now()
const now = () => clock

/** Abort the transactions of every claim/completion/reclaim whose 0-based number `shouldFail` accepts (a storage error). */
function failTxs(shouldFail: (n: number) => boolean): () => void {
  let n = 0
  const orig = IDBObjectStore.prototype.get
  const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
    const req = orig.apply(this, args)
    const tx = this.transaction
    if (tx.mode === 'readwrite' && shouldFail(n++)) queueMicrotask(() => { try { tx.abort() } catch { /* already finished */ } })
    return req
  })
  return () => spy.mockRestore()
}

describe('handler timeout and the abandoned-handler gate', () => {
  beforeEach(async () => {
    clock = Date.now()
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    okUpload.mockClear()
    localStorage.clear()
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  /** Register a handler that records dispatches and answers from the returned deferreds, one per call. */
  function hangingHandler(formId = 'f1') {
    const calls: Array<{ id: string; answer: ReturnType<typeof deferred<ReplayResult>>; ctx: Parameters<QueueHandler>[2] }> = []
    registerQueueHandler(formId, ((it: QueueItem, _urls: unknown, ctx: Parameters<QueueHandler>[2]) => {
      const answer = deferred<ReplayResult>()
      calls.push({ id: it.id, answer, ctx })
      return answer.promise
    }) as QueueHandler)
    return calls
  }
  /** Start a drain and wait until its n-th handler call was made; resolves { p }, the drain still running. */
  async function drainUntilDispatched(calls: unknown[], n = 1) {
    const p = runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT, onNote }).then((r) => { drained = true; return r })
    await until(() => calls.length >= n)
    return { p }
  }
  let drained = false
  let onNote = vi.fn()
  beforeEach(() => { drained = false; onNote = vi.fn() })

  it('stops waiting after HANDLER_TIMEOUT_MS, ends the drain, and leaves the row sending with its token (no attempt, no bump)', async () => {
    const calls = hangingHandler()
    await enqueue(item({ id: 'a' }))
    await enqueue(item({ id: 'b' }))
    const t0 = Date.now()
    const { p } = await drainUntilDispatched(calls)
    expect(drained).toBe(false)
    const res = await p
    expect(Date.now() - t0).toBeGreaterThanOrEqual(SHORT_TIMEOUT - 5) // it waited for the deadline, no longer
    expect(res.ran).toBe(true)
    expect(calls.map((c) => c.id)).toEqual(['a']) // the drain ended on the first timeout: b was not tried
    expect(await rowOf('a')).toMatchObject({ status: 'sending', attempts: 0, sendToken: expect.any(String) })
    expect(await rowOf('b')).toMatchObject({ status: 'pending', attempts: 0 })
    expect(res.recheckAt).toBeGreaterThanOrEqual(clock + LOCK_HELD_RECHECK_MS) // the 30 s floor while the abandoned call is unsettled
  })

  it('stamps sendingAt just before the dispatch, so the lease is counted from the handler call and not from a claim a slow upload left behind', async () => {
    const calls = hangingHandler()
    const slowUpload = vi.fn(async () => { clock += 4 * 60_000; return { ok: true as const, url: 'https://x/p.jpg' } })
    await enqueue({ ...item({ id: 'a' }), pendingPhotos: [{ field: 'photo_url', multiple: false, bucket: 'photos', folder: 'f', name: 'a.jpg', blob: new Blob(['x']) }] })
    const claimedAt = clock
    const p = runQueueOnce({ upload: slowUpload, now, handlerTimeoutMs: SHORT_TIMEOUT, onNote })
    await until(() => calls.length === 1)
    expect((await rowOf('a'))!.sendingAt).toBe(claimedAt + 4 * 60_000)
    await p
  })

  it('a second drain while the abandoned call is unsettled makes no handler call and counts no attempt, with the 30 s floor', async () => {
    const calls = hangingHandler()
    await enqueue(item({ id: 'a' }))
    await enqueue(item({ id: 'b' }))
    const { p } = await drainUntilDispatched(calls)
    await p
    const res2 = await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    expect(res2.ran).toBe(true)
    expect(calls).toHaveLength(1)
    expect(await rowOf('b')).toMatchObject({ status: 'pending', attempts: 0 })
    expect(okUpload).not.toHaveBeenCalled()
    expect(res2.recheckAt).toBeGreaterThanOrEqual(clock + LOCK_HELD_RECHECK_MS)
    // no tight loop: repeated drains keep answering the same floor and never dispatch
    for (let i = 0; i < 5; i++) expect((await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })).recheckAt).toBeGreaterThanOrEqual(clock + LOCK_HELD_RECHECK_MS)
    expect(calls).toHaveLength(1)
  })

  it('models Next\'s per-tab server-action queue: the next dispatch happens only after the abandoned call settled, in order', async () => {
    // A double whose "network dispatch" starts only when the previous call has settled.
    let tail: Promise<unknown> = Promise.resolve()
    const dispatched: string[] = []
    const firstAnswer = deferred<ReplayResult>()
    registerQueueHandler('f1', (async (it: QueueItem) => {
      const mine = tail.then(() => { dispatched.push(it.id) })
      const result: Promise<ReplayResult> = it.id === 'a' ? mine.then(() => firstAnswer.promise) : mine.then(() => ({ ok: true as const }))
      tail = result.catch(() => {})
      return result
    }) as QueueHandler)
    await enqueue(item({ id: 'a' }))
    await enqueue(item({ id: 'b' }))
    const p = runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    await until(() => dispatched.length === 1)
    await p
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT }) // gated: b must not even be handed to the queue behind the hung a
    expect(dispatched).toEqual(['a'])
    firstAnswer.resolve({ ok: true })
    await until(async () => (await rowOf('a')) === undefined) // the late success completed a through the fence
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    expect(dispatched).toEqual(['a', 'b'])
    expect(await listQueue()).toEqual([])
  })

  it('a late success completes the row normally while its token is still ours, clears the gate, and clears the draft', async () => {
    const calls = hangingHandler()
    writeDraft(draftKey('f1', 'u1'), { x: 1 }, Date.now())
    await enqueue(item({ id: 'a' }))
    const { p } = await drainUntilDispatched(calls)
    await p
    calls[0].answer.resolve({ ok: true })
    await until(async () => (await rowOf('a')) === undefined)
    expect(readDraft(draftKey('f1', 'u1'))).toBeNull()
    // the gate is clear: the next drain dispatches again
    await enqueue(item({ id: 'c' }))
    const { p: p2 } = await drainUntilDispatched(calls, 2)
    calls[1].answer.resolve({ ok: true })
    await p2
    expect(await listQueue()).toEqual([])
  })

  it('a late success after the lease expired and the row was reclaimed changes nothing: no dequeue, no draft clear, no toast', async () => {
    const calls = hangingHandler()
    writeDraft(draftKey('f1', 'u1'), { x: 1 }, Date.now())
    await enqueue(item({ id: 'a' }))
    const { p } = await drainUntilDispatched(calls)
    await p
    clock += SENDING_LEASE_MS + 5_000
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT, onNote }) // gated, but reclaim still runs
    expect(await rowOf('a')).toMatchObject({ status: 'pending', sendToken: undefined })
    calls[0].answer.resolve({ ok: true, note: 'filed already' })
    await new Promise((r) => setTimeout(r, 60)) // let the late completion run (nothing observable to wait for: it must change nothing)
    expect(await rowOf('a')).toMatchObject({ status: 'pending' })
    expect(readDraft(draftKey('f1', 'u1'))).not.toBeNull()
    expect(onNote).not.toHaveBeenCalled()
  })

  it('a late transient failure goes through the fence as a counted attempt; a late rejection too', async () => {
    const calls = hangingHandler()
    await enqueue(item({ id: 'a' }))
    const { p } = await drainUntilDispatched(calls)
    await p
    calls[0].answer.reject(new Error('boom'))
    await until(async () => (await rowOf('a'))?.status === 'pending')
    expect(await rowOf('a')).toMatchObject({ status: 'pending', attempts: 1, lastError: 'boom', sendToken: undefined })
  })

  it('a late tokenless result after the drain\'s lock epoch ended is not accepted', async () => {
    vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb({ name: DRAIN_LOCK_NAME }) } })
    const calls = hangingHandler()
    await enqueue(item({ id: 'a' }))
    const restore = failTxs((n) => n === 0) // the claim does not persist: the attempt runs tokenless under the granted lock
    const { p } = await drainUntilDispatched(calls)
    await p
    restore()
    expect(await rowOf('a')).toMatchObject({ status: 'pending' })
    expect((await rowOf('a'))!.sendToken).toBeUndefined() // the claim never persisted
    calls[0].answer.resolve({ ok: true })
    await new Promise((r) => setTimeout(r, 60)) // let the late completion run (nothing observable to wait for: it must change nothing)
    expect(await rowOf('a')).toMatchObject({ status: 'pending' }) // not dequeued: the epoch is over
  })

  it('an account switch while the abandoned call is unsettled dispatches nothing under the new account', async () => {
    const calls = hangingHandler()
    await enqueue(item({ id: 'a' }))
    const { p } = await drainUntilDispatched(calls)
    await p
    mockLocalUser('u2')
    await enqueue(item({ id: 'x', userId: 'u2' }))
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    expect(calls.map((c) => c.id)).toEqual(['a'])
    expect(await rowOf('x')).toMatchObject({ status: 'pending', attempts: 0 })
    calls[0].answer.resolve({ ok: true })
    await until(async () => (await rowOf('a')) === undefined)
    const { p: p2 } = await drainUntilDispatched(calls, 2)
    calls[1].answer.resolve({ ok: true })
    await p2
    expect(calls.map((c) => c.id)).toEqual(['a', 'x'])
  })

  it('the upload gets the owner id and a per-item abort signal (the stall bounds live in upload-photo-xhr)', async () => {
    registerQueueHandler('f1', (async () => ({ ok: true as const })) as QueueHandler)
    await enqueue({ ...item({ id: 'a' }), pendingPhotos: [{ field: 'photo_url', multiple: false, bucket: 'photos', folder: 'f', name: 'a.jpg', blob: new Blob(['x']) }] })
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    expect(okUpload).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({
      expectedUserId: 'u1', signal: expect.any(AbortSignal),
    }))
  })

  it('the production deadlines are the planned ones, the server action limit being 60 s (app/dashboard/layout.tsx maxDuration)', () => {
    expect(HANDLER_TIMEOUT_MS).toBe(120_000)
    expect(HANDLER_TIMEOUT_MS).toBeGreaterThan(60_000)
    expect(SENDING_LEASE_MS).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('a handler that answers in time is untouched: the row completes, nothing is abandoned, the next drain dispatches', async () => {
    const h = vi.fn(async () => ({ ok: true as const }))
    registerQueueHandler('f1', h as unknown as QueueHandler)
    await enqueue(item({ id: 'a' }))
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    await new Promise((r) => setTimeout(r, SHORT_TIMEOUT * 2)) // past the deadline: a leftover timer would abandon a call that is long done
    expect(await listQueue()).toEqual([])
    await enqueue(item({ id: 'b' }))
    await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
    expect(h).toHaveBeenCalledTimes(2)
    expect(await listQueue()).toEqual([])
  })
})

describe('handler context: a stale attempt never dispatches a second request', () => {
  beforeEach(async () => {
    clock = Date.now()
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests(); _resetRunQueueMemoryForTests()
    localStorage.clear()
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const confirmAnswers = { quick_restart: { quick_restart: { id: 'e', submitted_at: 'x', shift: 'DS', minutes: 0 } }, micro_shift: { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } } }

  for (const kind of ['quick_restart', 'micro_shift'] as const) {
    it(`a ${kind} answer that arrives after the timeout starts no second submit; the late result is a fenced retry`, async () => {
      const first = deferred<Record<string, unknown>>()
      const submit = vi.fn(async (..._a: unknown[]) => first.promise)
      registerQueueHandler('f1', makeSoundoffHandler(submit as never))
      await enqueue(item({ id: 'a', payload: [['entry_type', 'start']] }))
      const p = runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
      await until(() => submit.mock.calls.length === 1)
      await p
      first.resolve(confirmAnswers[kind])
      await until(async () => (await rowOf('a'))?.status === 'pending')
      expect(submit).toHaveBeenCalledTimes(1)
      expect(await rowOf('a')).toMatchObject({ status: 'pending', attempts: 1, lastError: 'Sending was interrupted.' })
    })

    it(`a ${kind} answer after the signed-in account changed mid-handler starts no second submit`, async () => {
      const first = deferred<Record<string, unknown>>()
      const submit = vi.fn(async (..._a: unknown[]) => first.promise)
      registerQueueHandler('f1', makeSoundoffHandler(submit as never))
      await enqueue(item({ id: 'a', payload: [['entry_type', 'start']] }))
      const p = runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
      await until(() => submit.mock.calls.length === 1)
      mockLocalUser('u2')
      first.resolve(confirmAnswers[kind])
      await p
      expect(submit).toHaveBeenCalledTimes(1)
      expect(await rowOf('a')).toMatchObject({ status: 'pending', attempts: 1 })
    })

    it(`a ${kind} answer for a current attempt still confirms and re-files once`, async () => {
      let n = 0
      const submit = vi.fn(async (..._a: unknown[]) => (++n === 1 ? confirmAnswers[kind] : { ok: true as const }))
      registerQueueHandler('f1', makeSoundoffHandler(submit as never))
      await enqueue(item({ id: 'a', payload: [['entry_type', 'start']] }))
      await runQueueOnce({ upload: okUpload, now, handlerTimeoutMs: SHORT_TIMEOUT })
      expect(submit).toHaveBeenCalledTimes(2)
      expect(await listQueue()).toEqual([])
    })
  }
})
