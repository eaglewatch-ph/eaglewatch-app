/**
 * @vitest-environment jsdom
 */
// Ownership + order of a send (offline outbox retry hardening). "Two tabs" are two isolated module contexts
// (vi.resetModules) that share ONE fake IndexedDB, so each has its own run-queue state, idb connection and
// handler registry, as two browser tabs do. Transaction failures are real aborts of the fake-indexeddb
// transaction (not a mocked helper), so the production helpers see exactly what a storage error looks like.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { draftKey, writeDraft } from '@/lib/forms/draft-storage'
import type { QueueItem } from '@/lib/offline/queue'

const session = vi.hoisted(() => ({ id: 'u1' as string | null }))
vi.mock('@/lib/offline/local-session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/offline/local-session')>('@/lib/offline/local-session')
  return { ...actual, localSessionUser: () => (session.id ? { kind: 'user' as const, id: session.id } : { kind: 'signed-out' as const }) }
})

type Tab = {
  idb: typeof import('@/lib/offline/idb')
  queue: typeof import('@/lib/offline/queue')
  rq: typeof import('@/lib/offline/run-queue')
  handlers: typeof import('@/lib/offline/queue-handlers')
}
async function openTab(): Promise<Tab> {
  vi.resetModules()
  const idb = await import('@/lib/offline/idb')
  const queue = await import('@/lib/offline/queue')
  const rq = await import('@/lib/offline/run-queue')
  const handlers = await import('@/lib/offline/queue-handlers')
  idb._resetOfflineDBForTests()
  await idb.openOfflineDB()
  return { idb, queue, rq, handlers }
}

const base = Date.now()
const okUpload = vi.fn(async () => ({ ok: true as const, url: 'https://x/p.jpg' }))
const GRANTED = { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb({ name: 'ew-offline-queue-drain' }) }

function row(over: Partial<QueueItem> & { id: string }): QueueItem {
  return {
    v: 1, formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${over.id}`, kind: 'formdata', payload: [['a', 'b']],
    doneUrls: [], pendingPhotos: [], status: 'pending', attempts: 0, savedAt: base - 10_000, label: 'L', ...over,
  }
}
const put = (t: Tab, r: QueueItem) => t.idb.idbPut('queue', r)
const get = (t: Tab, id: string) => t.idb.idbGet<QueueItem>('queue', id)

/** Abort the transactions of every claim/completion/reclaim (readwrite transactions that read a row) whose 0-based number `shouldFail` accepts. */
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

let A: Tab
let B: Tab
let calls: string[]
function handle(t: Tab, formId: string, fn: (item: QueueItem) => ReturnType<import('@/lib/offline/queue-handlers').QueueHandler> | Promise<unknown> = async () => ({ ok: true as const })) {
  t.handlers.registerQueueHandler(formId, (async (item: QueueItem) => { calls.push(item.id); return fn(item) }) as never)
}

beforeEach(async () => {
  session.id = 'u1'
  calls = []
  okUpload.mockClear()
  A = await openTab()
  await A.idb.idbClear('queue')
  B = await openTab()
  localStorage.clear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('claimSending / completeSend / reclaimIfExpired / retryFailed (the fence)', () => {
  it('two claims of one pending row: exactly one applies, the other is lost', async () => {
    await put(A, row({ id: 'a' }))
    const [x, y] = await Promise.all([A.queue.claimSending('a', base), B.queue.claimSending('a', base)])
    expect([x.kind, y.kind].sort()).toEqual(['applied', 'lost'])
    const stored = await get(A, 'a')
    const winner = [x, y].find((r) => r.kind === 'applied')!
    expect(stored).toMatchObject({ status: 'sending', sendingAt: base, sendToken: (winner as { token: string }).token })
  })

  it('a claim of a row that is gone, failed, or already sending answers lost and writes nothing', async () => {
    await put(A, row({ id: 'f', status: 'failed' }))
    await put(A, row({ id: 's', status: 'sending', sendToken: 'theirs', sendingAt: base }))
    expect((await A.queue.claimSending('missing', base)).kind).toBe('lost')
    expect((await A.queue.claimSending('f', base)).kind).toBe('lost')
    expect((await A.queue.claimSending('s', base)).kind).toBe('lost')
    expect(await get(A, 's')).toMatchObject({ sendToken: 'theirs' })
  })

  it('a claim whose transaction aborts answers failed and leaves the row pending', async () => {
    await put(A, row({ id: 'a' }))
    const restore = failTxs(() => true)
    expect((await A.queue.claimSending('a', base)).kind).toBe('failed')
    restore()
    expect(await get(A, 'a')).toMatchObject({ status: 'pending' })
  })

  it('a completion applies only for the stored token; a different or missing token is lost and writes nothing', async () => {
    await put(A, row({ id: 'a', status: 'sending', sendToken: 'mine', sendingAt: base }))
    expect(await B.queue.completeSend('a', 'other', () => true, { kind: 'dequeue' })).toBe('lost')
    expect(await B.queue.completeSend('a', null, () => true, { kind: 'dequeue' })).toBe('lost') // tokenless never takes a row that carries a token
    expect(await get(A, 'a')).toMatchObject({ status: 'sending', sendToken: 'mine' })
    expect(await A.queue.completeSend('a', 'mine', () => false, { kind: 'bump', error: 'x', at: 5 })).toBe('applied')
    expect(await get(A, 'a')).toMatchObject({ status: 'pending', attempts: 1, lastError: 'x', lastAttemptAt: 5, sendToken: undefined, sendingAt: undefined })
  })

  it('a tokenless completion is accepted only while its epoch is current (evaluated inside the transaction)', async () => {
    await put(A, row({ id: 'a' })) // pending, no token: the claim never persisted
    expect(await A.queue.completeSend('a', null, () => false, { kind: 'dequeue' })).toBe('lost') // late result: the drain's lock epoch ended
    expect(await get(A, 'a')).toMatchObject({ status: 'pending' })
    expect(await A.queue.completeSend('a', null, () => true, { kind: 'dequeue' })).toBe('applied')
    expect(await get(A, 'a')).toBeUndefined()
  })

  it('completion outcomes: note drops photos and the token, fail and release clear the lease', async () => {
    await put(A, row({ id: 'n', status: 'sending', sendToken: 't', sendingAt: base }))
    await put(A, row({ id: 'f', status: 'sending', sendToken: 't', sendingAt: base }))
    await put(A, row({ id: 'r', status: 'sending', sendToken: 't', sendingAt: base, attempts: 2 }))
    expect(await A.queue.completeSend('n', 't', () => false, { kind: 'note', note: 'filed' })).toBe('applied')
    expect(await A.queue.completeSend('f', 't', () => false, { kind: 'fail', error: 'nope' })).toBe('applied')
    expect(await A.queue.completeSend('r', 't', () => false, { kind: 'release' })).toBe('applied')
    expect(await get(A, 'n')).toMatchObject({ status: 'noted', note: 'filed', pendingPhotos: [], sendToken: undefined })
    expect(await get(A, 'f')).toMatchObject({ status: 'failed', lastError: 'nope', sendToken: undefined, sendingAt: undefined })
    expect(await get(A, 'r')).toMatchObject({ status: 'pending', attempts: 2, sendToken: undefined, sendingAt: undefined })
  })

  it('a completion whose transaction aborts answers failed (ownership unproven)', async () => {
    await put(A, row({ id: 'a', status: 'sending', sendToken: 't', sendingAt: base }))
    const restore = failTxs(() => true)
    expect(await A.queue.completeSend('a', 't', () => true, { kind: 'dequeue' })).toBe('failed')
    restore()
    expect(await get(A, 'a')).toMatchObject({ status: 'sending', sendToken: 't' })
  })

  it('reclaimIfExpired re-checks the CURRENT lease: a restamped row is not reclaimed; an expired one is, and its token is cleared', async () => {
    await put(A, row({ id: 'fresh', status: 'sending', sendToken: 't', sendingAt: base - 1000 }))
    await put(A, row({ id: 'old', status: 'sending', sendToken: 't', sendingAt: base - A.queue.SENDING_LEASE_MS - 5000 }))
    expect(await A.queue.reclaimIfExpired('fresh', 'x', base, base - 1)).toBe('lost')
    expect(await get(A, 'fresh')).toMatchObject({ status: 'sending', sendToken: 't' })
    expect(await A.queue.reclaimIfExpired('old', 'x', base, base - 1)).toBe('applied')
    expect(await get(A, 'old')).toMatchObject({ status: 'pending', attempts: 0, sendToken: undefined, sendingAt: undefined })
  })

  it('a row sending with no token (written by an older tab) is reclaimed by lease expiry as before', async () => {
    registerNothing()
    const sendingAt = base - 2 * 60 * 60 * 1000
    await put(A, row({ id: 'a', status: 'sending', sendingAt, attempts: 1, lastAttemptAt: sendingAt }))
    handle(A, 'f1')
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['a'])
    expect(await get(A, 'a')).toBeUndefined()
  })

  it('retryFailed: applies only to a failed row; a row a claim already took is never overwritten', async () => {
    await put(A, row({ id: 'f', status: 'failed', attempts: 3, lastError: 'boom' }))
    await put(A, row({ id: 'p' }))
    expect(await A.queue.retryFailed('p')).toBe('lost')
    expect(await A.queue.retryFailed('f')).toBe('applied')
    expect(await get(A, 'f')).toMatchObject({ status: 'pending', attempts: 4, lastAttemptAt: 0, lastError: 'Retrying…' })
    const claim = await A.queue.claimSending('f', base)
    expect(claim.kind).toBe('applied')
    expect(await B.queue.retryFailed('f')).toBe('lost')
    expect(await get(A, 'f')).toMatchObject({ status: 'sending', attempts: 4 })
  })

  it('retryFailed and a claim in flight together: the later transaction sees the earlier one, so the claim\'s token is never overwritten', async () => {
    await put(A, row({ id: 'f', status: 'failed' }))
    await A.queue.retryFailed('f')
    // a second Retry click (stale list) lands in the same moment as another tab's claim
    const [claim, retry] = await Promise.all([B.queue.claimSending('f', base), A.queue.retryFailed('f')])
    expect(claim.kind).toBe('applied')
    expect(retry).toBe('lost')
    expect(await get(A, 'f')).toMatchObject({ status: 'sending', sendToken: (claim as { token: string }).token })
  })
})

function registerNothing() { /* handlers are per tab; each test registers its own */ }

describe('two tabs, no Web Locks: exclusivity comes from the stored claim', () => {
  it('both tabs drain at once: the row is handed to exactly one handler', async () => {
    await put(A, row({ id: 'a' }))
    for (const t of [A, B]) handle(t, 'f1', async () => { await new Promise((r) => setTimeout(r, 5)); return { ok: true as const } })
    await Promise.all([A.rq.runQueueOnce({ upload: okUpload, now: () => base }), B.rq.runQueueOnce({ upload: okUpload, now: () => base })])
    expect(calls).toEqual(['a'])
    expect(await get(A, 'a')).toBeUndefined()
  })

  it('both claims fail (storage error): neither tab sends; the row waits 30 s; then one claims durably and wins', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1'); handle(B, 'f1')
    const restore = failTxs((n) => n < 2)
    const [ra, rb] = await Promise.all([A.rq.runQueueOnce({ upload: okUpload, now: () => base }), B.rq.runQueueOnce({ upload: okUpload, now: () => base })])
    restore()
    expect(calls).toEqual([])
    expect((await get(A, 'a'))!.sendToken).toBeUndefined()
    expect(await get(A, 'a')).toMatchObject({ status: 'pending' })
    expect(ra.recheckAt).toBe(base + A.rq.LOCK_HELD_RECHECK_MS)
    expect(rb.recheckAt).toBe(base + B.rq.LOCK_HELD_RECHECK_MS)
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base + 31_000 })
    await B.rq.runQueueOnce({ upload: okUpload, now: () => base + 31_000 })
    expect(calls).toEqual(['a'])
  })

  it('with every write failing and no lock, the row is never dispatched and the re-check stays on the 30 s floor', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1')
    const restore = failTxs(() => true)
    let clock = base
    let runs = 0
    while (clock <= base + 10 * 60_000) {
      const res = await A.rq.runQueueOnce({ upload: okUpload, now: () => clock })
      runs++
      if (res.recheckAt === null) break
      expect(res.recheckAt - clock).toBeGreaterThanOrEqual(A.rq.LOCK_HELD_RECHECK_MS)
      clock = res.recheckAt
    }
    restore()
    expect(calls).toEqual([])
    expect(runs).toBeLessThanOrEqual(10 * 60_000 / A.rq.LOCK_HELD_RECHECK_MS + 1)
  })
})

describe('under a granted Web Lock an unpersisted claim may dispatch', () => {
  beforeEach(() => { vi.stubGlobal('navigator', { locks: GRANTED }) })

  it('claim fails, the send succeeds: the (tokenless) row is dequeued and the draft cleared', async () => {
    await put(A, row({ id: 'a' }))
    writeDraft(draftKey('f1', 'u1'), { x: 1 }, Date.now())
    handle(A, 'f1')
    const restore = failTxs((n) => n === 0) // the claim only
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    restore()
    expect(calls).toEqual(['a'])
    expect(await get(A, 'a')).toBeUndefined()
    expect(localStorage.getItem(draftKey('f1', 'u1'))).toBeNull()
  })

  it('claim and completion both fail: side effects still run (the lock is ours), the row stays and waits for its backoff', async () => {
    await put(A, row({ id: 'a' }))
    writeDraft(draftKey('f1', 'u1'), { x: 1 }, Date.now())
    handle(A, 'f1', async () => ({ ok: true as const, note: 'Already filed.' }))
    const onNote = vi.fn()
    const restore = failTxs(() => true)
    await A.rq.runQueueOnce({ upload: okUpload, onNote, now: () => base })
    restore()
    expect(onNote).toHaveBeenCalledOnce()
    expect(localStorage.getItem(draftKey('f1', 'u1'))).toBeNull()
    expect(await get(A, 'a')).toMatchObject({ status: 'pending' })
  })
})

describe('a stale completion has no side effects', () => {
  const NOTE = 'Already filed.'
  beforeEach(() => { writeDraft(draftKey('f1', 'u1'), { x: 1 }, Date.now()) })

  it('the row was taken over meanwhile (a different token): result lost, draft kept, nothing announced, their row untouched', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1', async () => {
      await put(B, row({ id: 'a', status: 'sending', sendToken: 'their-token', sendingAt: base })) // reclaimed and re-claimed by another tab
      return { ok: true as const, note: NOTE }
    })
    const onNote = vi.fn()
    await A.rq.runQueueOnce({ upload: okUpload, onNote, now: () => base })
    expect(onNote).not.toHaveBeenCalled()
    expect(localStorage.getItem(draftKey('f1', 'u1'))).not.toBeNull()
    expect(await get(A, 'a')).toMatchObject({ status: 'sending', sendToken: 'their-token' })
  })

  it('the completion transaction fails before the token check and no lock is held: draft and toast untouched', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1', async () => ({ ok: true as const, note: NOTE }))
    const onNote = vi.fn()
    const restore = failTxs((n) => n === 2) // 0 = the claim, 1 = the pre-dispatch lease restamp, 2 = the completion
    await A.rq.runQueueOnce({ upload: okUpload, onNote, now: () => base })
    restore()
    expect(onNote).not.toHaveBeenCalled()
    expect(localStorage.getItem(draftKey('f1', 'u1'))).not.toBeNull()
    expect(await get(A, 'a')).toMatchObject({ status: 'sending' })
  })

  it('the same failure while this drain holds the granted lock: side effects run', async () => {
    vi.stubGlobal('navigator', { locks: GRANTED })
    await put(A, row({ id: 'a' }))
    handle(A, 'f1', async () => ({ ok: true as const, note: NOTE }))
    const onNote = vi.fn()
    const restore = failTxs((n) => n === 2) // the completion (0 = claim, 1 = restamp)
    await A.rq.runQueueOnce({ upload: okUpload, onNote, now: () => base })
    restore()
    expect(onNote).toHaveBeenCalledOnce()
    expect(localStorage.getItem(draftKey('f1', 'u1'))).toBeNull()
  })

  it('a note toast is not shown for a different signed-in account', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1', async () => { session.id = 'u2'; return { ok: true as const, note: NOTE } })
    const onNote = vi.fn()
    await A.rq.runQueueOnce({ upload: okUpload, onNote, now: () => base })
    expect(onNote).not.toHaveBeenCalled()
  })
})

describe('reclaim vs a fresh restamp', () => {
  it('a lease restamped between the read and the reclaim is not reclaimed, and nothing is resent', async () => {
    const expired = base - A.queue.SENDING_LEASE_MS - 60_000
    await put(A, row({ id: 'a', status: 'sending', sendToken: 'live', sendingAt: expired, attempts: 1, lastAttemptAt: expired }))
    handle(A, 'f1')
    const orig = IDBObjectStore.prototype.getAll
    let once = true
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
      const req = orig.apply(this, args)
      if (once) {
        once = false
        // the sender renews its lease right after we read the row
        req.addEventListener('success', () => { void put(B, row({ id: 'a', status: 'sending', sendToken: 'live', sendingAt: base, attempts: 1, lastAttemptAt: expired })) })
      }
      return req
    })
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual([])
    expect(await get(A, 'a')).toMatchObject({ status: 'sending', sendToken: 'live', sendingAt: base, attempts: 1 })
  })
})

describe('ordered families: sound-off Start before End', () => {
  const start = (over: Partial<QueueItem> = {}) => row({ id: 'start', formId: 'guard-soundoff', savedAt: base - 20_000, ...over })
  const end = (over: Partial<QueueItem> = {}) => row({ id: 'end', formId: 'guard-soundoff', savedAt: base - 10_000, ...over })
  const answers = (results: Record<string, unknown>) => async (item: QueueItem) => results[item.id] ?? { ok: true as const }
  const transient = { ok: false as const, transient: true as const, error: 'rate limit' }
  const permanent = { ok: false as const, transient: false as const, error: 'refused' }

  it('Start sends first, then End, in one pass', async () => {
    await put(A, end()); await put(A, start())
    handle(A, 'guard-soundoff')
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['start', 'end'])
    expect(await A.idb.idbGetAll('queue')).toEqual([])
  })

  it('Start fails transiently: End is held (not sent, no attempt counted), and the pass reports Start’s backoff end', async () => {
    await put(A, start()); await put(A, end())
    handle(A, 'guard-soundoff', answers({ start: transient }))
    const res = await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['start'])
    expect(await get(A, 'end')).toMatchObject({ status: 'pending', attempts: 0 })
    expect((await get(A, 'end'))!.sendToken).toBeUndefined()
    expect(res.recheckAt).toBe(base + A.rq.backoffMs(1))
  })

  it('End is held, with no time of its own, while Start is backing off for a long time', async () => {
    await put(A, start({ attempts: 5, lastAttemptAt: base - 1000 })); await put(A, end())
    handle(A, 'guard-soundoff')
    const res = await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual([])
    expect(res.recheckAt).toBe(base - 1000 + A.rq.backoffMs(5))
  })

  it('across tabs: while tab A has Start in flight (or backing off), tab B’s End is held; it goes once Start is gone', async () => {
    await put(A, start()); await put(A, end())
    handle(B, 'guard-soundoff')
    const claim = await A.queue.claimSending('start', base)
    expect(claim.kind).toBe('applied')
    expect((await B.queue.claimSending('end', base)).kind).toBe('held')
    await B.rq.runQueueOnce({ upload: okUpload, now: () => base + 1000 })
    expect(calls).toEqual([])
    expect(await A.queue.completeSend('start', (claim as { token: string }).token, () => false, { kind: 'dequeue' })).toBe('applied')
    await B.rq.runQueueOnce({ upload: okUpload, now: () => base + 2000 })
    expect(calls).toEqual(['end'])
  })

  it('a Start whose sender vanished is reclaimed by lease expiry and goes first, then End', async () => {
    await put(A, start({ status: 'sending', sendToken: 'gone', sendingAt: base })); await put(A, end())
    handle(B, 'guard-soundoff')
    await B.rq.runQueueOnce({ upload: okUpload, now: () => base + B.queue.SENDING_LEASE_MS + 60_000 })
    expect(calls).toEqual(['start', 'end'])
  })

  it('Start fails permanently: End is sent (the server answers it on its merits)', async () => {
    await put(A, start()); await put(A, end())
    handle(A, 'guard-soundoff', answers({ start: permanent }))
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['start', 'end'])
    expect(await get(A, 'start')).toMatchObject({ status: 'failed' })
  })

  it('a Start the 14-day rule has failed releases End', async () => {
    await put(A, start({ attempts: 1, savedAt: Date.now() - 15 * 24 * 60 * 60 * 1000 })); await put(A, end())
    handle(A, 'guard-soundoff')
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['end'])
  })

  it('a Start the guard discards (dequeued) releases End', async () => {
    await put(A, start({ status: 'failed' })); await put(A, end())
    handle(A, 'guard-soundoff')
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['end'])
  })

  it('the SA sound-off family orders the same way; another account’s Start does not hold this account’s End', async () => {
    await put(A, row({ id: 's1', formId: 'sa-soundoff', savedAt: base - 20_000, attempts: 5, lastAttemptAt: base - 1000 }))
    await put(A, row({ id: 's2', formId: 'sa-soundoff', savedAt: base - 10_000 }))
    await put(A, row({ id: 'other', formId: 'guard-soundoff', userId: 'u2', savedAt: base - 30_000, attempts: 5, lastAttemptAt: base - 1000 }))
    await put(A, end())
    handle(A, 'sa-soundoff'); handle(A, 'guard-soundoff')
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['end'])
  })

  it('guard arrival is independent of the sound-off family, both ways', async () => {
    await put(A, row({ id: 'arrival', formId: 'guard-arrival', savedAt: base - 30_000, attempts: 5, lastAttemptAt: base - 1000 }))
    await put(A, start())
    handle(A, 'guard-arrival'); handle(A, 'guard-soundoff')
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['start']) // a backing-off arrival does not hold the sound-off

    calls = []
    await A.idb.idbClear('queue')
    await put(A, start({ attempts: 5, lastAttemptAt: base - 1000 }))
    await put(A, row({ id: 'arrival', formId: 'guard-arrival', savedAt: base - 5000 }))
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(calls).toEqual(['arrival']) // and a backing-off sound-off does not hold the arrival
  })
})

describe('restampSending (the lease restarts at the dispatch)', () => {
  it('applies only for the stored token; a different token, a pending row or a missing row is lost and writes nothing', async () => {
    await put(A, row({ id: 'a', status: 'sending', sendToken: 'mine', sendingAt: base - 4 * 60_000 }))
    await put(A, row({ id: 'p' }))
    expect(await B.queue.restampSending('a', 'other', base)).toBe('lost')
    expect(await B.queue.restampSending('p', 'mine', base)).toBe('lost')
    expect(await B.queue.restampSending('missing', 'mine', base)).toBe('lost')
    expect(await get(A, 'a')).toMatchObject({ sendingAt: base - 4 * 60_000 })
    expect(await A.queue.restampSending('a', 'mine', base)).toBe('applied')
    expect(await get(A, 'a')).toMatchObject({ status: 'sending', sendToken: 'mine', sendingAt: base })
  })

  it('a row another tab took over while this one uploaded is not dispatched: lost at the restamp', async () => {
    await put(A, row({ id: 'a', pendingPhotos: [{ field: 'photo_url', multiple: false, bucket: 'photos', folder: 'f', name: 'a.jpg', blob: new Blob(['x']) }] }))
    handle(A, 'f1')
    const takenOver = vi.fn(async () => {
      await put(B, { ...(await get(B, 'a'))!, sendToken: 'tab-b-token' }) // B reclaimed and re-claimed it during our upload
      return { ok: true as const, url: 'https://x/p.jpg' }
    })
    await A.rq.runQueueOnce({ upload: takenOver, now: () => base })
    expect(calls).toEqual([]) // never dispatched
    expect(await get(A, 'a')).toMatchObject({ status: 'sending', sendToken: 'tab-b-token' }) // and left exactly as B has it
  })
})

describe('R3-B1: a lease restamp that did not commit', () => {
  it('no granted lock: the restamp transaction aborts, so nothing is dispatched; the claim is handed back (pending, no attempt counted)', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1')
    const restore = failTxs((n) => n === 1) // 0 = the claim, 1 = the pre-dispatch lease restamp, 2 = the release
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    restore()
    expect(calls).toEqual([])
    expect(await get(A, 'a')).toMatchObject({ status: 'pending', attempts: 0, sendToken: undefined, sendingAt: undefined })
  })

  it('granted lock: the same aborted restamp still dispatches (the lock proves exclusivity)', async () => {
    vi.stubGlobal('navigator', { locks: GRANTED })
    await put(A, row({ id: 'a' }))
    handle(A, 'f1')
    const restore = failTxs((n) => n === 1)
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    restore()
    expect(calls).toEqual(['a'])
  })
})

describe('R3-F1: failing a never-claimed row writes only while the stored row is still pending', () => {
  it('a row another tab claimed after this pass read it is not failed, and its token is kept', async () => {
    await put(A, row({ id: 'a', savedAt: base - 20_000 }))
    await put(A, row({ id: 'b', formId: 'no-such-form', savedAt: base - 10_000 }))
    handle(A, 'f1', async () => {
      // while this tab is busy with 'a', another tab claims 'b'
      await put(B, { ...(await get(B, 'b'))!, status: 'sending', sendToken: 'tab-b-token', sendingAt: base })
      return { ok: true as const }
    })
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(await get(A, 'b')).toMatchObject({ status: 'sending', sendToken: 'tab-b-token', sendingAt: base })
    expect((await get(A, 'b'))!.lastError).toBeUndefined()
  })

  it('a row that is still pending is marked failed', async () => {
    await put(A, row({ id: 'b', formId: 'no-such-form' }))
    await A.rq.runQueueOnce({ upload: okUpload, now: () => base })
    expect(await get(A, 'b')).toMatchObject({ status: 'failed' })
  })
})
