/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbGet, idbPut, openOfflineDB } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'

const state = vi.hoisted(() => ({
  session: { kind: 'user', id: 'A' } as LocalSession,
  failTransactions: false,
  sessionId: 's1' as string | null,
  failNext: 0, // the next N transactions abort (a transient failure), then writes work again
  events: [] as string[],
}))
const spies = vi.hoisted(() => ({ sendNotice: vi.fn() }))

vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => state.session }))
vi.mock('@/lib/offline/session-cookie', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/session-cookie')>()),
  localSessionId: () => state.sessionId,
}))
vi.mock('@/lib/offline/notices', () => ({
  sendNotice: spies.sendNotice,
  isSignedOutLatched: () => false,
}))
vi.mock('@/lib/offline/idb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/idb')>()
  return {
    ...actual,
    idbMetaTransaction: (...args: Parameters<typeof actual.idbMetaTransaction>) => {
      state.events.push(`txn(deny-persisted=${window.localStorage.getItem('ew-offline-deny:thing') !== null})`)
      if (state.failNext > 0) {
        state.failNext -= 1
        return Promise.resolve(undefined)
      }
      return state.failTransactions ? Promise.resolve(undefined) : actual.idbMetaTransaction(...args)
    },
  }
})

type Row = { key: string; value: { userId: string; label: string }; etag?: string }
const put = (resource: string, etag: string, label = 'old') =>
  idbPut('meta', { key: resource, value: { userId: 'A', label }, etag })
const getRow = (resource: string) => idbGet<Row>('meta', resource)
const getCursor = async (resource: string) =>
  (await idbGet<{ value: { nextSeq: number; appliedSeq: number; revision: number } }>('meta', `seed:${resource}`))?.value

type Mod = typeof import('@/lib/offline/ordered-seed')
async function freshModule(): Promise<Mod> {
  vi.resetModules()
  return import('@/lib/offline/ordered-seed')
}

describe('revokeOfflineResource', () => {
  let mod: Mod
  beforeEach(async () => {
    state.session = { kind: 'user', id: 'A' }
    state.failTransactions = false
    state.failNext = 0
    state.sessionId = 's1'
    state.events = []
    spies.sendNotice.mockReset()
    spies.sendNotice.mockImplementation(() => void state.events.push('notice'))
    window.localStorage.clear()
    vi.stubGlobal('navigator', { locks: undefined })
    _resetOfflineDBForTests()
    await openOfflineDB()
    await idbClear('meta')
    mod = await freshModule()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('AT8: transaction aborts and the old record is still stored: null in this tab and in a second tab, until a later commit', async () => {
    await put('thing', 'e1')
    state.failTransactions = true
    await mod.revokeOfflineResource('thing', 'e1')
    expect((await getRow('thing'))?.etag).toBe('e1') // still on disk
    expect(await mod.readAdmittedRecord('thing')).toBeNull()

    const second = await freshModule() // a second tab: no memory, only safe-storage
    expect(second.isEtagDenied('thing', 'e1')).toBe(true)
    expect(await second.readAdmittedRecord('thing')).toBeNull()

    state.failTransactions = false
    const res = await second.runOrderedSeed<{ label: string }>('thing', {
      fetch: async () => ({ status: 200, payload: { userId: 'A', label: 'new' }, etag: 'e2' }),
    })
    expect(res).toBe('applied')
    expect((await second.readAdmittedRecord<{ label: string }>('thing'))?.value.label).toBe('new')
    expect(window.localStorage.getItem('ew-offline-deny:thing')).toBeNull()
  })

  it('a downgrade whose replacement write fails: the reader shows null, never the old record', async () => {
    await put('thing', 'e1', 'old')
    state.failTransactions = true // the delete AND any replacement write both fail
    await mod.revokeOfflineResource('thing', 'e1')
    const res = await mod.runOrderedSeed<{ label: string }>('thing', {
      fetch: async () => ({ status: 200, payload: { userId: 'A', label: 'downgraded' }, etag: 'e0' }),
    })
    expect(res).toBe('skipped')
    expect(await mod.readAdmittedRecord('thing')).toBeNull()
  })

  it('sends the deny notice and persists the etag BEFORE the delete is attempted', async () => {
    await put('thing', 'e1')
    await mod.revokeOfflineResource('thing', 'e1')
    expect(spies.sendNotice).toHaveBeenCalledWith({ kind: 'deny', resource: 'thing', etag: 'e1' })
    expect(state.events[0]).toBe('notice')
    expect(state.events[1]).toBe('txn(deny-persisted=true)')
  })

  it('deletes the record, bumps the cursor past every issued seq, and retries once on failure', async () => {
    await put('thing', 'e1')
    await idbPut('meta', { key: 'seed:thing', value: { nextSeq: 5, appliedSeq: 3, revision: 2 } })
    await mod.revokeOfflineResource('thing', 'e1')
    expect(await getRow('thing')).toBeUndefined()
    expect(await getCursor('thing')).toEqual({ nextSeq: 6, appliedSeq: 5, revision: 3 })

    state.events = []
    state.failTransactions = true
    await mod.revokeOfflineResource('thing', 'e9')
    expect(state.events.filter((e) => e.startsWith('txn')).length).toBe(2) // one try + one retry
  })

  it('an answer that started before the revoke is not applied after it', async () => {
    await put('thing', 'e1')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const run = mod.runOrderedSeed<{ label: string }>('thing', {
      fetch: async () => {
        await gate
        return { status: 200, payload: { userId: 'A', label: 'late' }, etag: 'e2' }
      },
    })
    await vi.waitFor(async () => expect((await getCursor('thing'))?.nextSeq).toBe(2))
    await mod.revokeOfflineResource('thing', 'e1')
    release()
    expect(await run).toBe('skipped')
    expect(await getRow('thing')).toBeUndefined()
  })

  it('revoking resource Y touches nothing of X (record, cursor, notices)', async () => {
    await put('x', 'ex')
    await put('y', 'ey')
    await idbPut('meta', { key: 'seed:x', value: { nextSeq: 4, appliedSeq: 3, revision: 1 } })
    const before = await getCursor('x')
    await mod.revokeOfflineResource('y', 'ey')
    expect(await getCursor('x')).toEqual(before)
    expect((await getRow('x'))?.etag).toBe('ex')
    expect(await mod.readAdmittedRecord('x')).not.toBeNull()
    expect(window.localStorage.getItem('ew-offline-deny:x')).toBeNull()
    for (const call of spies.sendNotice.mock.calls) expect(call[0].resource).toBe('y')
  })

  it('the denied etag is cleared after a successful 304', async () => {
    await put('thing', 'e1')
    state.failTransactions = true
    await mod.revokeOfflineResource('thing', 'e1') // delete failed: record stays, denied
    expect(await mod.readAdmittedRecord('thing')).toBeNull()
    state.failTransactions = false
    const res = await mod.runOrderedSeed('thing', { fetch: async () => ({ status: 304 as const }) })
    expect(res).toBe('renewed')
    expect(mod.isEtagDenied('thing', 'e1')).toBe(false)
    expect((await mod.readAdmittedRecord('thing'))?.etag).toBe('e1')
  })

  it('both stores refusing writes: the denial is held in memory only (this tab), not in a fresh tab', async () => {
    await put('thing', 'e1')
    state.failTransactions = true
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    await expect(mod.revokeOfflineResource('thing', 'e1')).resolves.toBeUndefined()
    expect(await mod.readAdmittedRecord('thing')).toBeNull()
    const fresh = await freshModule()
    expect(await fresh.readAdmittedRecord('thing')).not.toBeNull() // the documented limit
  })

  it('isEtagDenied is false for a missing etag and for an etag never denied', () => {
    expect(mod.isEtagDenied('thing', undefined)).toBe(false)
    expect(mod.isEtagDenied('thing', 'never')).toBe(false)
  })

  it('readAdmittedRecord returns the record when nothing is denied, null when absent', async () => {
    expect(await mod.readAdmittedRecord('thing')).toBeNull()
    await put('thing', 'e1')
    expect(await mod.readAdmittedRecord('thing')).toEqual({ value: { userId: 'A', label: 'old' }, etag: 'e1' })
  })

  // PR 1f: failed-decision fence (opt-in via request.fence).
  describe('failed-decision fence', () => {
    type P = { userId: string; label: string }
    const FENCE_KEY = 'ew-offline-fence:thing'
    // The stored fence is one key per raised seq (FENCE_KEY:<seq>); the fence is the highest.
    const storedFence = (): number | null => {
      let max: number | null = null
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i)
        if (k?.startsWith(`${FENCE_KEY}:`)) max = Math.max(max ?? 0, Number(k.slice(FENCE_KEY.length + 1)))
      }
      return max
    }
    const denied = { status: 'denied' as const }
    const onDenied = { deleteMetaKeys: ['thing:checked'] }
    const ok = (label: string, etag: string) => ({ status: 200 as const, payload: { userId: 'A', label }, etag })
    const rowOf = (resource: string) => idbGet<Row & { seq?: number }>('meta', resource)
    const deferred = <T,>() => {
      let resolve!: (v: T) => void
      const promise = new Promise<T>((r) => (resolve = r))
      return { promise, resolve }
    }
    const tick = () => new Promise<void>((r) => setTimeout(r, 40))
    const denyNotices = () => spies.sendNotice.mock.calls.filter((c) => c[0].kind === 'deny')

    it('one transient abort of the denial commit is retried in place: denied, no fence, no deny notice', async () => {
      const tabX = await freshModule()
      const slow200 = deferred<{ status: 200; payload: P; etag: string }>()
      const x = tabX.runOrderedSeed<P>('thing', { fetch: () => slow200.promise })
      await tick()
      const y = mod.runOrderedSeed<P>('thing', {
        fetch: async () => {
          state.failNext = 1 // only the commit aborts, once
          return denied
        },
        onDenied,
        fence: true,
      })
      expect(await y).toBe('denied')
      expect(storedFence()).toBeNull()
      expect(denyNotices()).toEqual([])
      slow200.resolve(ok('older', 'e1'))
      expect(await x).toBe('skipped')
      expect(await getRow('thing')).toBeUndefined()
    })

    it('a denial that fails twice raises the fence, sends a deny notice, and the older in-flight 200 is refused', async () => {
      const tabX = await freshModule()
      const slow200 = deferred<{ status: 200; payload: P; etag: string }>()
      const x = tabX.runOrderedSeed<P>('thing', { fetch: () => slow200.promise })
      await tick()
      const res = await mod.runOrderedSeed<P>('thing', {
        fetch: async () => {
          state.failNext = 2
          return denied
        },
        onDenied,
        fence: true,
      })
      expect(res).toBe('failed')
      expect(storedFence()).toBe(2)
      expect(spies.sendNotice).toHaveBeenCalledWith({ kind: 'deny', resource: 'thing', etag: 'fence' })
      slow200.resolve(ok('older', 'e1'))
      expect(await x).toBe('skipped')
      expect(await getRow('thing')).toBeUndefined() // the older save never became readable
    })

    // Catches: a fenced save (seq 1), then a fenced denial (seq 2) that a later failed write turns into a fence, with an UNFENCED renewal (seq 3, another
    // tab) landing in between: the renewed row kept seq 1, so fence 2 hid a row that is newer than the denial and the offline copy vanished for no reason.
    it.each([
      ['a 304 renewal', { status: 304 as const }, 'e1'],
      ['a 200 with new content', { status: 200 as const, payload: { userId: 'A', label: 'renewed' }, etag: 'e2' }, 'e2'],
    ])('an unfenced %s (seq 3) after a fenced save stays readable when the seq-2 denial later raises fence 2', async (_n, answer, etag) => {
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('saved', 'e1'), fence: true })).toBe('applied') // seq 1
      expect((await rowOf('thing'))?.seq).toBe(1)
      const tabX = await freshModule()
      const slowDenial = deferred<void>()
      const x = tabX.runOrderedSeed<P>('thing', {
        fetch: async () => {
          await slowDenial.promise
          state.failNext = 2 // the denial's commit aborts twice: it fails closed with fence 2
          return denied
        },
        onDenied,
        fence: true,
      }) // seq 2
      await tick()
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => answer })).toBe(answer.status === 304 ? 'renewed' : 'applied') // seq 3, no fence option
      expect((await rowOf('thing'))?.seq).toBe(3)
      slowDenial.resolve()
      expect(await x).toBe('failed')
      expect(storedFence()).toBe(2)
      expect((await mod.readAdmittedRecord<P>('thing'))?.etag).toBe(etag)
    })

    it('the fence is held in memory when the storage write fails, and still hides the record in this tab', async () => {
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('one', 'e1'), fence: true })
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('denied')
      })
      const res = await mod.runOrderedSeed<P>('thing', {
        fetch: async () => {
          state.failNext = 2
          return denied
        },
        onDenied,
        fence: true,
      })
      expect(res).toBe('failed')
      expect(await mod.readAdmittedRecord('thing')).toBeNull()
    })

    it('an older commit that landed first stays unreadable after a failed downgrade, and a later seed makes the row readable again', async () => {
      await put('thing', 'e1', 'old') // E1 on disk, no seq (pre-fence row)
      await idbPut('meta', { key: 'seed:thing', value: { nextSeq: 2, appliedSeq: 1, revision: 1 } })
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('e2-copy', 'e2'), fence: true })).toBe('applied') // seq 2
      expect((await rowOf('thing'))?.seq).toBe(2)
      expect(await mod.readAdmittedRecord('thing')).not.toBeNull()

      const failed = await mod.runOrderedSeed<P>('thing', {
        fetch: async () => {
          state.failNext = 2
          return ok('downgrade', 'e1') // seq 3
        },
        fence: true,
      })
      expect(failed).toBe('failed')
      expect(await mod.readAdmittedRecord('thing')).toBeNull() // row seq 2 <= fence 3

      spies.sendNotice.mockClear()
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('fresh', 'e3'), fence: true })).toBe('applied') // seq 4
      expect(storedFence()).toBe(3) // the fence only rises: the row's seq 4 is what readmits it
      expect(spies.sendNotice).toHaveBeenCalledWith({ kind: 'revision', resource: 'thing', n: 3 })
      expect((await mod.readAdmittedRecord<P>('thing'))?.value.label).toBe('fresh')
    })

    it('a stale fence above an empty (cleared) cursor never locks saving out: the first seed takes seq > fence and its row is readable', async () => {
      window.localStorage.setItem(`${FENCE_KEY}:300`, '1')
      const res = await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('x', 'e1'), fence: true })
      expect(res).toBe('applied')
      expect((await getCursor('thing'))?.appliedSeq).toBe(301)
      expect(storedFence()).toBe(300)
      expect((await mod.readAdmittedRecord('thing'))?.etag).toBe('e1')
    })

    it('clearFence removes the fence', async () => {
      window.localStorage.setItem(`${FENCE_KEY}:9`, '1')
      await put('thing', 'e1')
      expect(await mod.readAdmittedRecord('thing')).toBeNull() // row without seq, fence exists
      mod.clearFence('thing')
      expect(storedFence()).toBeNull()
      expect(await mod.readAdmittedRecord('thing')).not.toBeNull()
    })

    it('with fence off a failed commit is skipped once: no retry, no fence key, no deny notice, no seq on the row', async () => {
      const res = await mod.runOrderedSeed<P>('thing', {
        fetch: async () => {
          state.failNext = 1 // the commit aborts; a retry would show as a third transaction
          return ok('x', 'e1')
        },
      })
      expect(res).toBe('skipped')
      expect(state.events.filter((e) => e.startsWith('txn')).length).toBe(2) // start + one commit
      expect(storedFence()).toBeNull()
      expect(denyNotices()).toEqual([])
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('y', 'e2') })).toBe('applied')
      expect(await rowOf('thing')).toEqual({ key: 'thing', value: { userId: 'A', label: 'y' }, etag: 'e2' })
    })

    it('an identity-style row with no seq is admitted when no fence exists', async () => {
      await put('thing', 'e1')
      expect(await mod.readAdmittedRecord('thing')).not.toBeNull()
    })

    // ---- round 1 review fixes
    const failTwice = () => {
      state.failNext = 2
    }

    it('R1-B1: a denial for B that leaves A\'s fenced row in place does not reopen A\'s copy', async () => {
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('a-copy', 'e1'), fence: true }) // seq 1
      expect(
        await mod.runOrderedSeed<P>('thing', { fetch: async () => (failTwice(), denied), onDenied, fence: true }), // seq 2
      ).toBe('failed')
      state.session = { kind: 'user', id: 'B' }
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => denied, onDenied, fence: true })).toBe('denied') // seq 3
      expect((await getRow('thing'))?.value.userId).toBe('A') // B's denial leaves A's row alone
      state.session = { kind: 'user', id: 'A' }
      expect(await mod.readAdmittedRecord('thing')).toBeNull()
    })

    it('R1-B2: a failed 200 that carries the same etag as at start still fences a row another tab committed meanwhile', async () => {
      await put('thing', 'e1', 'restricted')
      const tabX = await freshModule()
      const olderBroad = deferred<{ status: 200; payload: P; etag: string }>()
      const newerRestricted = deferred<{ status: 200; payload: P; etag: string }>()
      const x = tabX.runOrderedSeed<P>('thing', { fetch: () => olderBroad.promise, fence: true }) // seq 1
      await tick()
      const y = mod.runOrderedSeed<P>('thing', { fetch: () => newerRestricted.promise, fence: true }) // seq 2
      await tick()
      olderBroad.resolve(ok('broad', 'e2'))
      expect(await x).toBe('applied')
      failTwice()
      newerRestricted.resolve(ok('restricted', 'e1')) // same etag as at start: the old check saw "not a decision"
      expect(await y).toBe('failed')
      expect(await mod.readAdmittedRecord('thing')).toBeNull() // the broad copy must not stay readable
    })

    it('R1-B3: a commit with a higher seq never removes the fence key (a remove could erase a fence another tab just raised)', async () => {
      window.localStorage.setItem(`${FENCE_KEY}:2`, '1')
      const remove = vi.spyOn(Storage.prototype, 'removeItem')
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('x', 'e1'), fence: true })).toBe('applied') // seq 3
      expect(remove.mock.calls.filter((c) => String(c[0]).startsWith(FENCE_KEY))).toEqual([])
      expect(storedFence()).toBe(2)
    })

    it('R1-B5: an unreadable localStorage after the fence was raised still hides the row in that tab', async () => {
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('one', 'e1'), fence: true })
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => (failTwice(), denied), onDenied, fence: true })).toBe('failed')
      expect(storedFence()).toBe(2) // the write itself worked
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('blocked')
      })
      vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
        throw new Error('blocked')
      })
      expect(await mod.readAdmittedRecord('thing')).toBeNull()
    })

    it('R1-B6: a request for A that cannot start its commit after the cookie became B raises no fence and sends no deny notice', async () => {
      await put('thing', 'e1')
      const res = await mod.runOrderedSeed<P>('thing', {
        fetch: async () => {
          state.session = { kind: 'user', id: 'B' }
          failTwice()
          return denied
        },
        onDenied,
        fence: true,
      })
      expect(res).toBe('stale')
      expect(storedFence()).toBeNull()
      expect(denyNotices()).toEqual([])
    })

    it('R1-B7: a 304 that renewed the row after an older denial started is not hidden by that denial\'s failed write', async () => {
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('one', 'e1'), fence: true }) // seq 1
      const tabX = await freshModule()
      const slowDenial = deferred<{ status: 'denied' }>()
      const x = tabX.runOrderedSeed<P>('thing', { fetch: () => slowDenial.promise, onDenied, fence: true }) // seq 2
      await tick()
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => ({ status: 304 as const }), fence: true })).toBe('renewed') // seq 3
      expect((await rowOf('thing'))?.seq).toBe(3)
      failTwice()
      slowDenial.resolve(denied)
      expect(await x).toBe('failed') // fence 2
      expect(await mod.readAdmittedRecord('thing')).not.toBeNull()
    })

    it('R1-F1: a denial whose write fails twice with fence off returns failed (no fence, no deny notice), not skipped', async () => {
      await put('thing', 'e1')
      const res = await mod.runOrderedSeed<P>('thing', { fetch: async () => (failTwice(), denied), onDenied })
      expect(res).toBe('failed')
      expect(state.events.filter((e) => e.startsWith('txn')).length).toBe(3) // start + commit + one retry
      expect(storedFence()).toBeNull()
      expect(denyNotices()).toEqual([])
    })

    it('R2-B1: a tab that cannot see the stored fence writes its lower key without erasing the higher one', async () => {
      const tabX = await freshModule()
      const slowDenial = deferred<{ status: 'denied' }>()
      const x = tabX.runOrderedSeed<P>('thing', { fetch: () => slowDenial.promise, onDenied, fence: true }) // seq 1
      await tick()
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('row', 'e1'), fence: true }) // seq 2, row seq 2
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => (failTwice(), denied), onDenied, fence: true })).toBe('failed') // fence 3
      const realKey = Storage.prototype.key
      const blind = vi.spyOn(Storage.prototype, 'key').mockImplementation(function (this: Storage, i: number) {
        const k = realKey.call(this, i)
        return k?.startsWith(FENCE_KEY) ? null : k // a stale view: no fence key is visible to enumeration
      })
      failTwice()
      slowDenial.resolve(denied)
      expect(await x).toBe('failed') // tab X raises its older seq 1 without seeing fence 3
      blind.mockRestore()
      expect(window.localStorage.getItem(`${FENCE_KEY}:1`)).not.toBeNull() // X really wrote its lower key
      expect(window.localStorage.getItem(`${FENCE_KEY}:3`)).not.toBeNull() // and the higher one survives
      const fresh = await freshModule()
      expect(await fresh.readAdmittedRecord('thing')).toBeNull() // row seq 2 is still behind fence 3
    })

    it('R3-B3: a tab that has seen the fence still hides the row when storage enumeration later throws', async () => {
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('one', 'e1'), fence: true }) // seq 1
      await mod.runOrderedSeed<P>('thing', { fetch: async () => ok('two', 'e2'), fence: true }) // seq 2, row seq 2
      expect(await mod.runOrderedSeed<P>('thing', { fetch: async () => (failTwice(), denied), onDenied, fence: true })).toBe('failed') // fence 3, raised in this tab
      const tabB = await freshModule()
      expect(await tabB.readAdmittedRecord('thing')).toBeNull() // B reads fence 3 from storage
      vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
        throw new Error('blocked')
      })
      expect(await tabB.readAdmittedRecord('thing')).toBeNull() // and remembers it
    })
  })
})
