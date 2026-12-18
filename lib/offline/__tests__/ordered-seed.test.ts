import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbGet, idbPut, openOfflineDB } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'

const state = vi.hoisted(() => ({ session: { kind: 'user', id: 'A' } as LocalSession, latched: false, sessionId: null as string | null, sessionIds: [] as Array<string | null> }))
const spies = vi.hoisted(() => ({ sendNotice: vi.fn() }))

vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => state.session }))
vi.mock('@/lib/offline/session-cookie', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/session-cookie')>()),
  localSessionId: () => (state.sessionIds.length > 0 ? state.sessionIds.shift()! : state.sessionId), // sessionIds: scripted reads, first to last
}))
vi.mock('@/lib/offline/notices', () => ({
  sendNotice: spies.sendNotice,
  isSignedOutLatched: () => state.latched,
}))

import { readAdmittedRecord, registerOfflineResource, registeredOfflineResources, runOrderedSeed } from '@/lib/offline/ordered-seed'

type Payload = { userId: string; label: string }
type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
// fake-indexeddb advances on timers; under a loaded machine 0 ms is not always enough for a start txn
const tick = () => new Promise<void>((r) => setTimeout(r, 40))
const ok = (userId: string, label: string, etag?: string) =>
  ({ status: 200 as const, payload: { userId, label }, etag })

type Row = { key: string; value: Payload; etag?: string }
const record = async (resource: string) => (await idbGet<Row>('meta', resource)) ?? null
const cursor = async (resource: string) =>
  (await idbGet<{ key: string; value: { nextSeq: number; appliedSeq: number; revision: number } }>('meta', `seed:${resource}`))?.value

describe('runOrderedSeed', () => {
  beforeEach(async () => {
    Object.defineProperty(state, 'session', { value: { kind: 'user', id: 'A' }, writable: true, configurable: true })
    state.latched = false
    state.sessionId = null
    state.sessionIds = []
    spies.sendNotice.mockReset()
    // Node ships Web Locks; with it a second request queues behind the first fetch.
    vi.stubGlobal('navigator', { locks: undefined })
    _resetOfflineDBForTests()
    await openOfflineDB()
    await idbClear('meta')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('applies a 200 for the signed-in user and records the cursor', async () => {
    const res = await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'one', 'e1') })
    expect(res).toBe('applied')
    expect(await record('thing')).toEqual({ key: 'thing', value: { userId: 'A', label: 'one' }, etag: 'e1' })
    expect(await cursor('thing')).toEqual({ nextSeq: 2, appliedSeq: 1, revision: 1 })
  })

  it('registerOfflineResource adds to the cleared set', () => {
    registerOfflineResource('thing-x')
    expect(registeredOfflineResources()).toContain('thing-x')
  })

  describe('AT6: a late answer is never applied', () => {
    it('answer for A resolving after the cookie became B -> nothing written', async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e0' })
      const d = deferred<ReturnType<typeof ok>>()
      const run = runOrderedSeed<Payload>('thing', { fetch: () => d.promise })
      await tick()
      state.session = { kind: 'user', id: 'B' }
      d.resolve(ok('A', 'new', 'e1'))
      expect(await run).toBe('skipped')
      expect((await record('thing'))?.value.label).toBe('old')
    })

    it('answer for A resolving after the sign-out latch -> nothing written', async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e0' })
      const d = deferred<ReturnType<typeof ok>>()
      const run = runOrderedSeed<Payload>('thing', { fetch: () => d.promise })
      await tick()
      state.latched = true
      d.resolve(ok('A', 'new', 'e1'))
      expect(await run).toBe('skipped')
      expect((await record('thing'))?.value.label).toBe('old')
    })

    it('answer resolving after a newer answer of the same user (another tab) -> nothing written', async () => {
      // A second module instance is another tab: its request is not aborted by this tab's, so only `seq` orders them.
      vi.resetModules()
      const otherTab = await import('@/lib/offline/ordered-seed')
      const first = deferred<ReturnType<typeof ok>>()
      const second = deferred<ReturnType<typeof ok>>()
      const r1 = otherTab.runOrderedSeed<Payload>('thing', { fetch: () => first.promise })
      await tick()
      const r2 = runOrderedSeed<Payload>('thing', { fetch: () => second.promise })
      await tick()
      second.resolve(ok('A', 'newer', 'e2'))
      expect(await r2).toBe('applied')
      first.resolve(ok('A', 'older', 'e1'))
      expect(await r1).toBe('skipped')
      expect((await record('thing'))?.value.label).toBe('newer')
    })

    it('in one tab a superseded request is dropped at once, even if its answer comes later', async () => {
      const first = deferred<ReturnType<typeof ok>>()
      const r1 = runOrderedSeed<Payload>('thing', { fetch: () => first.promise })
      await tick()
      const r2 = runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'newer', 'e2') })
      expect(await r1).toBe('skipped') // settles without its answer
      expect(await r2).toBe('applied')
      first.resolve(ok('A', 'older', 'e1'))
      expect((await record('thing'))?.value.label).toBe('newer')
    })

    it('a payload naming another user than the one signed in is not applied', async () => {
      const res = await runOrderedSeed<Payload>('thing', { fetch: async () => ok('B', 'x', 'e1') })
      expect(res).toBe('skipped')
      expect(await record('thing')).toBeNull()
    })
  })

  it('304 with a changed stored etag is not applied', async () => {
    await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e0' })
    const d = deferred<{ status: 304 }>()
    let seenEtag: string | undefined
    const run = runOrderedSeed<Payload>('thing', {
      fetch: (_s, etag) => {
        seenEtag = etag
        return d.promise
      },
    })
    await vi.waitFor(() => expect(seenEtag).toBe('e0'))
    await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'other' }, etag: 'e9' })
    d.resolve({ status: 304 })
    expect(await run).toBe('skipped')
  })

  it('304 with an unchanged stored etag renews', async () => {
    await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e0' })
    const res = await runOrderedSeed<Payload>('thing', { fetch: async () => ({ status: 304 as const }) })
    expect(res).toBe('renewed')
    expect((await record('thing'))?.etag).toBe('e0')
    expect((await cursor('thing'))?.appliedSeq).toBe(1)
  })

  it('does not send another user\'s stored etag with the request', async () => {
    await idbPut('meta', { key: 'thing', value: { userId: 'B', label: 'old' }, etag: 'eB' })
    let seen: string | undefined = 'unset'
    await runOrderedSeed<Payload>('thing', { fetch: async (_s, etag) => ((seen = etag), ok('A', 'x', 'e1')) })
    expect(seen).toBeUndefined()
  })

  it('AT7: two resources keep independent counters', async () => {
    const slow = deferred<ReturnType<typeof ok>>()
    const second = runOrderedSeed<Payload>('res-two', { fetch: () => slow.promise })
    await tick()
    expect(await runOrderedSeed<Payload>('identity-like', { fetch: async () => ok('A', 'i', 'e1') })).toBe('applied')
    slow.resolve(ok('A', 'two', 'e2'))
    expect(await second).toBe('applied')
    expect((await cursor('res-two'))?.appliedSeq).toBe(1)
    expect((await cursor('identity-like'))?.appliedSeq).toBe(1)
  })

  it('unknown or signed-out at start -> skipped without a fetch', async () => {
    const fetch = vi.fn()
    state.session = { kind: 'unknown' }
    expect(await runOrderedSeed<Payload>('thing', { fetch })).toBe('skipped')
    state.session = { kind: 'signed-out' }
    expect(await runOrderedSeed<Payload>('thing', { fetch })).toBe('skipped')
    state.session = { kind: 'user', id: 'A' }
    state.latched = true
    expect(await runOrderedSeed<Payload>('thing', { fetch })).toBe('skipped')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('a new request aborts the previous one', async () => {
    const signals: AbortSignal[] = []
    const never = new Promise<never>(() => {})
    void runOrderedSeed<Payload>('thing', { fetch: (s) => (signals.push(s), never) })
    await vi.waitFor(() => expect(signals.length).toBe(1))
    void runOrderedSeed<Payload>('thing', { fetch: (s) => (signals.push(s), never) })
    await vi.waitFor(() => expect(signals.length).toBe(2))
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
  })

  it('a fetch that rejects (abort or network) is skipped, not thrown', async () => {
    const res = await runOrderedSeed<Payload>('thing', { fetch: async () => { throw new Error('x') } })
    expect(res).toBe('skipped')
  })

  it('works when navigator.locks is absent', async () => {
        expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1') })).toBe('applied')
  })

  // E2E scenario 5 (shared-phone.spec.ts): A's identity request is held in tab 1 while B signs in on tab 2. The Web
  // Lock is origin-wide, so a lock shared by every account let A's held fetch stall B's seed for as long as the network
  // took. Node's real `navigator.locks` is the shared origin here; a second module instance is the second tab.
  describe('cross-tab lock liveness', () => {
    const realLocks = (globalThis as { navigator?: Navigator }).navigator?.locks
    const otherTab = async () => {
      vi.resetModules()
      return import('@/lib/offline/ordered-seed')
    }
    const within = <T,>(p: Promise<T>, ms: number) =>
      Promise.race([p, new Promise<'timed-out'>((r) => setTimeout(() => r('timed-out'), ms))])

    it("a request held for A in one tab does not hold up B's seed in another tab", async () => {
      expect(realLocks).toBeDefined()
      vi.stubGlobal('navigator', { locks: realLocks })
      const held = deferred<ReturnType<typeof ok>>()
      const tab1 = runOrderedSeed<Payload>('thing', { fetch: () => held.promise }) // ignores its signal, like a hung socket
      await tick()
      state.session = { kind: 'user', id: 'B' }
      const tab2 = await otherTab()
      const b = tab2.runOrderedSeed<Payload>('thing', { fetch: async () => ok('B', 'b', 'eB') })
      try {
        expect(await within(b, 2_000)).toBe('applied')
        expect((await record('thing'))?.value.userId).toBe('B')
      } finally {
        held.resolve(ok('A', 'late', 'eA'))
        await tab1
        await b
      }
      expect((await record('thing'))?.value.userId).toBe('B') // A's late answer still loses
    })

    it('a fetch that never answers is abandoned after timeoutMs and frees the lock for the same account', async () => {
      vi.stubGlobal('navigator', { locks: realLocks })
      const hung = deferred<ReturnType<typeof ok>>()
      let firstSignal: AbortSignal | undefined
      const tab1 = runOrderedSeed<Payload>('thing', {
        fetch: (s) => ((firstSignal = s), hung.promise), // never settles on its own, ignores the signal
        timeoutMs: 50,
      })
      await tick()
      const tab2 = await otherTab()
      const fresh = tab2.runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'fresh', 'e2') })
      try {
        expect(await within(tab1, 2_000)).toBe('skipped')
        expect(firstSignal?.aborted).toBe(true)
        expect(await within(fresh, 2_000)).toBe('applied')
        expect((await record('thing'))?.value.label).toBe('fresh')
      } finally {
        hung.resolve(ok('A', 'stale', 'e1'))
        await tab1
        await fresh
      }
    })

    it('a fetch that answers inside timeoutMs is applied and its timer cleared', async () => {
      const clear = vi.spyOn(globalThis, 'clearTimeout')
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1'), timeoutMs: 5_000 })).toBe('applied')
      expect(clear).toHaveBeenCalled()
      clear.mockRestore()
    })

    it('the default time limit is 30 seconds', async () => {
      const { SEED_FETCH_TIMEOUT_MS } = await import('@/lib/offline/ordered-seed')
      expect(SEED_FETCH_TIMEOUT_MS).toBe(30_000)
    })

    it('the lock is named per resource and per account', async () => {
      const request = vi.fn(async (_name: string, cb: () => Promise<unknown>) => cb())
      vi.stubGlobal('navigator', { locks: { request } })
      await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1') })
      state.session = { kind: 'user', id: 'B' }
      await runOrderedSeed<Payload>('thing', { fetch: async () => ok('B', 'y', 'e2') })
      expect(request.mock.calls.map((c) => c[0])).toEqual(['ew-seed:thing:A', 'ew-seed:thing:B'])
    })
  })

  it('uses navigator.locks when present (single-flight)', async () => {
    const request = vi.fn(async (_name: string, cb: () => Promise<unknown>) => cb())
    vi.stubGlobal('navigator', { locks: { request } })
    expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1') })).toBe('applied')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('IDB unavailable -> skipped, no throw', async () => {
    vi.stubGlobal('indexedDB', undefined)
    _resetOfflineDBForTests()
    const fetch = vi.fn()
    expect(await runOrderedSeed<Payload>('thing', { fetch })).toBe('skipped')
  })

  it('revision notice is sent only after the commit', async () => {
    const seenAtNotice: Array<Promise<unknown>> = []
    spies.sendNotice.mockImplementation(() => {
      seenAtNotice.push(cursor('thing'))
    })
    await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1') })
    expect(spies.sendNotice).toHaveBeenCalledWith({ kind: 'revision', resource: 'thing', n: 1 })
    expect(await seenAtNotice[0]).toMatchObject({ appliedSeq: 1, revision: 1 })
  })

  it('no revision notice when nothing was applied', async () => {
    state.session = { kind: 'user', id: 'A' }
    await runOrderedSeed<Payload>('thing', { fetch: async () => ok('B', 'x', 'e1') })
    expect(spies.sendNotice).not.toHaveBeenCalled()
  })

  it('F4: the commit callback performs no await between the cookie read and the puts', async () => {
    const events: string[] = []
    const realPut = IDBObjectStore.prototype.put
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['put']>) {
      events.push('put')
      return realPut.apply(this, a)
    })
    let reads = 0
    Object.defineProperty(state, 'session', {
      configurable: true,
      get() {
        reads += 1
        // The commit's read is the 2nd (start check is the 1st). Flip on a microtask
        // scheduled from inside the callback: any await in the callback lets it in.
        if (reads === 2) {
          events.push('read')
          void Promise.resolve().then(() => events.push('flip'))
        }
        return { kind: 'user', id: 'A' }
      },
    })
    const res = await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1') })
    putSpy.mockRestore()
    expect(res).toBe('applied')
    const commit = events.slice(events.indexOf('read'))
    expect(commit.slice(0, 3)).toEqual(['read', 'put', 'put'])
    expect(commit.indexOf('flip')).toBeGreaterThan(2)
  })

  // PR 1f: ordered denial (opt-in). A denial is a real ordered commit, not a side delete.
  describe('ordered denial', () => {
    const stamp = (resource: string) => idbGet<{ key: string }>('meta', `${resource}:checked`)
    const denied = { status: 'denied' as const }
    const onDenied = { deleteMetaKeys: ['thing:checked'] }

    it('a committed denial deletes the row AND the listed stamp, advances appliedSeq and sends one revision', async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e1' })
      await idbPut('meta', { key: 'thing:checked', value: { at: 1 } })
      const res = await runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied })
      expect(res).toBe('denied')
      expect(await record('thing')).toBeNull()
      expect(await stamp('thing')).toBeUndefined()
      expect(await cursor('thing')).toEqual({ nextSeq: 2, appliedSeq: 1, revision: 1 })
      expect(spies.sendNotice.mock.calls).toEqual([[{ kind: 'revision', resource: 'thing', n: 1 }]])
    })

    it("a denial leaves another user's row and stamp alone (catches A's 403 erasing B's copy)", async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'B', label: 'b-copy' }, etag: 'eB' })
      await idbPut('meta', { key: 'thing:checked', value: { at: 1 } })
      const res = await runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied })
      expect(res).toBe('denied')
      expect((await record('thing'))?.value.label).toBe('b-copy')
      expect(await stamp('thing')).toBeDefined()
      expect(await cursor('thing')).toEqual({ nextSeq: 2, appliedSeq: 1, revision: 0 })
      expect(spies.sendNotice).not.toHaveBeenCalled()
    })

    it('a denial for a user whose cookie flipped meanwhile is stale and writes nothing', async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e1' })
      const d = deferred<{ status: 'denied' }>()
      const run = runOrderedSeed<Payload>('thing', { fetch: () => d.promise, onDenied })
      await tick()
      state.session = { kind: 'user', id: 'B' }
      d.resolve(denied)
      expect(await run).toBe('stale')
      expect((await record('thing'))?.value.label).toBe('old')
    })

    it('403/304 order: a stale denial never erases a copy a newer 304 renewed (row AND stamp survive)', async () => {
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'one', 'e1') })).toBe('applied')
      await idbPut('meta', { key: 'thing:checked', value: { at: 1 } })
      vi.resetModules()
      const tabX = await import('@/lib/offline/ordered-seed')
      const slow403 = deferred<{ status: 'denied' }>()
      const x = tabX.runOrderedSeed<Payload>('thing', { fetch: () => slow403.promise, onDenied })
      await tick()
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ({ status: 304 as const }) })).toBe('renewed')
      slow403.resolve(denied)
      expect(await x).toBe('stale')
      expect((await record('thing'))?.value.label).toBe('one')
      expect(await stamp('thing')).toBeDefined()
    })

    it('empty phone: a denial beats an older in-flight 200 and leaves no guide row and no stamp', async () => {
      vi.resetModules()
      const tabX = await import('@/lib/offline/ordered-seed')
      const slow200 = deferred<ReturnType<typeof ok>>()
      const x = tabX.runOrderedSeed<Payload>('thing', { fetch: () => slow200.promise })
      await tick()
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied })).toBe('denied')
      slow200.resolve(ok('A', 'older', 'e1'))
      expect(await x).toBe('skipped')
      expect(await record('thing')).toBeNull()
      expect(await stamp('thing')).toBeUndefined()
      expect(spies.sendNotice).not.toHaveBeenCalled() // nothing was deleted
    })

    it('with fence off a refused 200 is just skipped and the row never gets a seq field', async () => {
      vi.resetModules()
      const tabX = await import('@/lib/offline/ordered-seed')
      const slow200 = deferred<ReturnType<typeof ok>>()
      const x = tabX.runOrderedSeed<Payload>('thing', { fetch: () => slow200.promise })
      await tick()
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'newer', 'e2') })).toBe('applied')
      slow200.resolve(ok('A', 'older', 'e1'))
      expect(await x).toBe('skipped')
      expect(Object.keys((await record('thing')) ?? {}).sort()).toEqual(['etag', 'key', 'value'])
    })

    // R1-B4: with the cursor started over (a wiped database), an answer issued before the sign-out must not beat a denial decided after it.
    it('a pre-sign-out 200 (seq 8) never recreates a copy after the restarted cursor let a new denial commit at seq 1', async () => {
      state.sessionId = 's1'
      await idbPut('meta', { key: 'seed:thing', value: { nextSeq: 8, appliedSeq: 0, revision: 0 } })
      vi.resetModules()
      const tabX = await import('@/lib/offline/ordered-seed')
      const old200 = deferred<ReturnType<typeof ok>>()
      const x = tabX.runOrderedSeed<Payload>('thing', { fetch: () => old200.promise, fence: true })
      await tick()
      await idbClear('meta') // the cursor starts over (a wiped database; clearOfflineUserData advances it, never deletes it)
      state.sessionId = 's2' // signed back in as the same account: a new browser session
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied, fence: true })).toBe('denied')
      old200.resolve(ok('A', 'before-sign-out', 'e1'))
      expect(await x).toBe('skipped')
      expect(await record('thing')).toBeNull()
    })

    // R2-B2: a missing session id cannot prove "same session": a 200 is refused, a denial still commits.
    it('R2-B2: with no session id a fenced 200 is refused, but a denial still commits (the revoked copy must go)', async () => {
      state.sessionId = null
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'x', 'e1'), fence: true })).toBe('failed') // fails closed (R3-B2)
      expect(await record('thing')).toBeNull()
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e0' })
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied, fence: true })).toBe('denied')
      expect(await record('thing')).toBeNull()
    })

    // R2-B3: onDenied alone (no fence) binds the request too, whatever answer comes back.
    it('R2-B3: an onDenied request without fence whose pre-sign-out 200 arrives after a new session\'s denial is refused', async () => {
      state.sessionId = 's1'
      await idbPut('meta', { key: 'seed:thing', value: { nextSeq: 8, appliedSeq: 0, revision: 0 } })
      vi.resetModules()
      const tabX = await import('@/lib/offline/ordered-seed')
      const old200 = deferred<ReturnType<typeof ok>>()
      const x = tabX.runOrderedSeed<Payload>('thing', { fetch: () => old200.promise, onDenied })
      await tick()
      await idbClear('meta')
      state.sessionId = 's2'
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied })).toBe('denied')
      old200.resolve(ok('A', 'before-sign-out', 'e1'))
      expect(await x).toBe('skipped')
      expect(await record('thing')).toBeNull()
    })

    // R2-F1: the session is the one the fetch is sent under, not the one at call time (a request can wait on the lock).
    it('R2-F1: a request queued on the lock across a sign-out/sign-in binds to the session its fetch runs under', async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'old' }, etag: 'e0' })
      state.sessionId = 's1'
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      vi.stubGlobal('navigator', { locks: { request: (_n: string, cb: () => Promise<unknown>) => gate.then(cb) } })
      const run = runOrderedSeed<Payload>('thing', { fetch: async () => denied, onDenied, fence: true })
      await tick()
      state.sessionId = 's2' // signed out and back in while queued
      release()
      expect(await run).toBe('denied')
      expect(await record('thing')).toBeNull()
    })

    it('R3-B1: a session that changes while the seq is being taken is never bound: no fetch, skipped', async () => {
      state.sessionIds = ['s1', 's2'] // read before start(), then after it
      const fetch = vi.fn(async () => ok('A', 'x', 'e1'))
      expect(await runOrderedSeed<Payload>('thing', { fetch, fence: true })).toBe('skipped')
      expect(fetch).not.toHaveBeenCalled()
      expect(await record('thing')).toBeNull()
    })

    it('R3-B2: a fenced 200 refused for a missing session id hides the broader row already stored', async () => {
      state.sessionId = 's1'
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'broad', 'e1'), fence: true })).toBe('applied')
      expect(await readAdmittedRecord('thing')).not.toBeNull()
      state.sessionId = null // the user id still decodes, the session id does not
      expect(await runOrderedSeed<Payload>('thing', { fetch: async () => ok('A', 'restricted', 'e2'), fence: true })).toBe('failed')
      expect(await readAdmittedRecord('thing')).toBeNull()
      expect(spies.sendNotice).toHaveBeenCalledWith({ kind: 'deny', resource: 'thing', etag: 'e1' })
    })

    it('R4-B1/R5-B1: an option-less request whose seq crossed a session change never fetches (no stale-seq denial, no dropped current one)', async () => {
      await idbPut('meta', { key: 'thing', value: { userId: 'A', label: 'new-session-copy' }, etag: 'e1' })
      state.sessionIds = ['s1', 's2'] // read before start(), then after it
      const fetch = vi.fn(async () => denied)
      expect(await runOrderedSeed<Payload>('thing', { fetch })).toBe('skipped')
      expect(fetch).not.toHaveBeenCalled() // the next seed takes a fresh seq under S2
      expect((await record('thing'))?.value.label).toBe('new-session-copy')
    })

    it('R4-B3: an account switch after the UNPROVEN commit callback raises no fence over the next account\'s row', async () => {
      // own resource: the fence memory of earlier tests in this file must not leak in
      await idbPut('meta', { key: 'r4-b3', value: { userId: 'B', label: 'b-copy' }, etag: 'eB' }) // no seq: hidden by any fence
      let reads = 0
      Object.defineProperty(state, 'session', {
        configurable: true,
        get() {
          reads += 1 // 1: run start, 2: the commit callback; later reads happen after the transaction completed
          return { kind: 'user', id: reads <= 2 ? 'A' : 'B' }
        },
      })
      state.sessionId = null // the commit callback cannot prove the session: UNPROVEN
      expect(await runOrderedSeed<Payload>('r4-b3', { fetch: async () => ok('A', 'x', 'e2'), fence: true })).toBe('skipped')
      expect(spies.sendNotice).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'deny' }))
      expect(await readAdmittedRecord('r4-b3')).not.toBeNull()
    })
  })
})
