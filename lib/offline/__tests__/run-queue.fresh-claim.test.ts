/**
 * @vitest-environment jsdom
 */
// Review round 1 of the offline retry hardening (PR #1922):
//  - R1-B1: a claim whose transaction did not commit must not dispatch a row on the Web Lock alone; the lock proves
//    exclusivity, not that the row is still pending, past its backoff, or free of an older sound-off row.
//  - R1-B2: a successful claim sends the row it stored (checkpoints, backoff), not the snapshot read earlier in the pass.
// "Two tabs" are isolated module contexts over ONE fake IndexedDB (as in run-queue.ownership.test.ts); a failing claim is a
// real abort of the fake-indexeddb transaction.
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { QueueItem, PendingPhoto } from '@/lib/offline/queue'

const session = vi.hoisted(() => ({ id: 'u1' as string | null }))
vi.mock('@/lib/offline/local-session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/offline/local-session')>('@/lib/offline/local-session')
  return { ...actual, localSessionUser: () => (session.id ? { kind: 'user' as const, id: session.id } : { kind: 'signed-out' as const }) }
})

type Tab = {
  idb: typeof import('@/lib/offline/idb')
  rq: typeof import('@/lib/offline/run-queue')
  handlers: typeof import('@/lib/offline/queue-handlers')
}
async function openTab(): Promise<Tab> {
  vi.resetModules()
  const idb = await import('@/lib/offline/idb')
  await import('@/lib/offline/queue')
  const rq = await import('@/lib/offline/run-queue')
  const handlers = await import('@/lib/offline/queue-handlers')
  idb._resetOfflineDBForTests()
  await idb.openOfflineDB()
  return { idb, rq, handlers }
}

const base = Date.now()
const GRANTED = { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => cb({ name: 'ew-offline-queue-drain' }) }

function row(over: Partial<QueueItem> & { id: string }): QueueItem {
  return {
    v: 1, formId: 'f1', userId: 'u1', clientSubmissionId: `cs-${over.id}`, kind: 'formdata', payload: [['a', 'b']],
    doneUrls: [], pendingPhotos: [], status: 'pending', attempts: 0, savedAt: base - 10_000, label: 'L', ...over,
  }
}
function photo(name: string, over: Partial<PendingPhoto> = {}): PendingPhoto {
  return { field: 'photo_urls', multiple: true, bucket: 'photos', folder: 'uir', name, blob: new Blob([name]), ...over }
}
const put = (t: Tab, r: QueueItem) => t.idb.idbPut('queue', r)
const get = (t: Tab, id: string) => t.idb.idbGet<QueueItem>('queue', id)

/** Abort the readwrite transactions that read a row (claims, completions) whose 0-based number `shouldFail` accepts. */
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
const upload = vi.fn(async () => ({ ok: true as const, url: 'https://x/new.jpg' }))
function handle(t: Tab, formId: string, fn: (item: QueueItem, urls: Record<string, string[]>) => Promise<unknown> = async () => ({ ok: true as const })) {
  t.handlers.registerQueueHandler(formId, (async (item: QueueItem, urls: Record<string, string[]>) => { calls.push(item.id); return fn(item, urls) }) as never)
}

beforeEach(async () => {
  session.id = 'u1'
  calls = []
  upload.mockClear()
  A = await openTab()
  await A.idb.idbClear('queue')
  B = await openTab()
  localStorage.clear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('R1-B1: a claim that did not commit, under a granted Web Lock', () => {
  beforeEach(() => { vi.stubGlobal('navigator', { locks: GRANTED }) })
  const start = (over: Partial<QueueItem> = {}) => row({ id: 'start', formId: 'guard-soundoff', savedAt: base - 20_000, ...over })
  const end = (over: Partial<QueueItem> = {}) => row({ id: 'end', formId: 'guard-soundoff', savedAt: base - 10_000, ...over })

  it('End’s claim aborts while Start backs off: End is not dispatched, stays pending, and is sent after Start', async () => {
    await put(A, start({ attempts: 1, lastAttemptAt: base - 1000 })); await put(A, end())
    handle(A, 'guard-soundoff')
    const restore = failTxs((n) => n === 0) // End’s claim (Start is backing off, so it is never claimed)
    await A.rq.runQueueOnce({ upload, now: () => base })
    restore()
    expect(calls).toEqual([])
    expect(await get(A, 'end')).toMatchObject({ status: 'pending', attempts: 0 })
    expect((await get(A, 'end'))!.sendToken).toBeUndefined()
    await A.rq.runQueueOnce({ upload, now: () => base - 1000 + A.rq.backoffMs(1) + 1 })
    expect(calls).toEqual(['start', 'end'])
  })

  it('the row left pending/backing off by another tab while the claim aborted is not dispatched', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1')
    const orig = IDBObjectStore.prototype.get
    let n = 0
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
      const req = orig.apply(this, args)
      const tx = this.transaction
      if (tx.mode === 'readwrite' && n++ === 0) {
        queueMicrotask(() => { try { tx.abort() } catch { /* already finished */ } })
        // the other tab bumped the row meanwhile: it is backing off now
        void put(B, row({ id: 'a', attempts: 1, lastAttemptAt: base }))
      }
      return req
    })
    await A.rq.runQueueOnce({ upload, now: () => base })
    expect(calls).toEqual([])
    expect(await get(A, 'a')).toMatchObject({ status: 'pending', attempts: 1, lastAttemptAt: base })
  })

  it('when nothing contradicts it (still pending, due, no older row) the unpersisted claim still dispatches', async () => {
    await put(A, row({ id: 'a' }))
    handle(A, 'f1')
    const restore = failTxs((n) => n === 0)
    await A.rq.runQueueOnce({ upload, now: () => base })
    restore()
    expect(calls).toEqual(['a'])
    expect(await get(A, 'a')).toBeUndefined()
  })
})

describe('R1-B2: a successful claim sends the stored row, not the earlier snapshot (two tabs, no Web Locks)', () => {
  const x = () => row({ id: 'x', savedAt: base - 20_000, formId: 'fx' })
  const y = (over: Partial<QueueItem> = {}) => row({ id: 'y', savedAt: base - 10_000, pendingPhotos: [photo('1.jpg'), photo('2.jpg')], ...over })

  it('the other tab checkpointed and bumped the row after our snapshot: nothing is uploaded or sent this pass', async () => {
    await put(A, x()); await put(A, y())
    handle(A, 'f1')
    handle(A, 'fx', async () => {
      // while A sends x, tab B uploads y's photos, checkpoints them and returns y to pending after a transient failure
      await put(B, y({ attempts: 1, lastAttemptAt: base, pendingPhotos: [photo('1.jpg', { uploadedUrl: 'https://x/b1.jpg', uploadedAt: base }), photo('2.jpg', { uploadedUrl: 'https://x/b2.jpg', uploadedAt: base })] }))
      return { ok: true as const }
    })
    await A.rq.runQueueOnce({ upload, now: () => base })
    expect(upload).not.toHaveBeenCalled()
    expect(calls).toEqual(['x'])
    const stored = (await get(A, 'y'))!
    expect(stored).toMatchObject({ status: 'pending', attempts: 1, lastAttemptAt: base })
    expect(stored.sendToken).toBeUndefined()
  })

  it('the other tab checkpointed the photos and the row is due: the checkpoints are reused, nothing is uploaded again', async () => {
    await put(A, x()); await put(A, y())
    const seen: Record<string, string[]>[] = []
    handle(A, 'f1', async (_i, urls) => { seen.push(urls); return { ok: true as const } })
    handle(A, 'fx', async () => {
      await put(B, y({ attempts: 1, lastAttemptAt: base - 60_000, pendingPhotos: [photo('1.jpg', { uploadedUrl: 'https://x/b1.jpg', uploadedAt: base }), photo('2.jpg', { uploadedUrl: 'https://x/b2.jpg', uploadedAt: base })] }))
      return { ok: true as const }
    })
    await A.rq.runQueueOnce({ upload, now: () => base })
    expect(upload).not.toHaveBeenCalled()
    expect(seen).toEqual([{ photo_urls: ['https://x/b1.jpg', 'https://x/b2.jpg'] }])
  })
})
