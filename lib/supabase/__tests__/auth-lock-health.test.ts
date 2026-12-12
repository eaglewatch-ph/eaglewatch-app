/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

const { localSessionExpiresAt } = vi.hoisted(() => ({ localSessionExpiresAt: vi.fn<() => number | null>(() => null) }))
vi.mock('@/lib/offline/session-cookie', () => ({ localSessionExpiresAt }))
import {
  GET_SESSION_TIMEOUT_MS, REFRESH_BUDGET_MS, _resetAuthLockHangForTests, getAuthLockHang, getAuthLockHangSource, getSessionTimeBoxed,
  noteAuthLockHang, subscribeAuthLockHang, useAuthLockHang,
} from '@/lib/supabase/auth-lock-health'

const client = (getSession: () => Promise<unknown>) => ({ auth: { getSession } }) as never

const setOnline = (v: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(v)
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); _resetAuthLockHangForTests(); localSessionExpiresAt.mockReturnValue(null) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('getSessionTimeBoxed', () => {
  it('returns the session when getSession answers', async () => {
    const session = { access_token: 't', user: { id: 'u1' } }
    await expect(getSessionTimeBoxed(client(async () => ({ data: { session } })), { timeoutMs: 100 })).resolves.toEqual({ session })
  })
  it('a null session is an answer, not a failure', async () => {
    await expect(getSessionTimeBoxed(client(async () => ({ data: { session: null } })), { timeoutMs: 100 })).resolves.toEqual({ session: null })
  })
  it("'timeout' when getSession never settles", async () => {
    const p = getSessionTimeBoxed(client(() => new Promise(() => {})), { timeoutMs: GET_SESSION_TIMEOUT_MS })
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    await expect(p).resolves.toBe('timeout')
  })
  it("'threw' when getSession rejects", async () => {
    await expect(getSessionTimeBoxed(client(async () => { throw new Error('Lock stolen') }), { timeoutMs: 100 })).resolves.toBe('threw')
  })
  it("'aborted' when the signal fires while waiting, and when it is already aborted", async () => {
    const ac = new AbortController()
    const p = getSessionTimeBoxed(client(() => new Promise(() => {})), { timeoutMs: 10_000, signal: ac.signal })
    ac.abort()
    await expect(p).resolves.toBe('aborted')
    await expect(getSessionTimeBoxed(client(async () => ({ data: { session: null } })), { timeoutMs: 100, signal: ac.signal })).resolves.toBe('aborted')
  })
})

describe("getSessionTimeBoxed 'slow' (a timeout that is not a stuck lock)", () => {
  const nowSec = () => Math.floor(Date.now() / 1000)
  const hang = async (online = true, beforeTimeout?: () => void) => {
    setOnline(online)
    const p = getSessionTimeBoxed(client(() => new Promise(() => {})), { timeoutMs: GET_SESSION_TIMEOUT_MS })
    beforeTimeout?.()
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    return p
  }
  it('a real hang (online, token not due, or expiry unreadable) is still a timeout', async () => {
    await expect(hang()).resolves.toBe('timeout')
    localSessionExpiresAt.mockReturnValue(nowSec() + 3600)
    await expect(hang()).resolves.toBe('timeout')
  })
  it('offline at the start -> slow', async () => {
    await expect(hang(false)).resolves.toBe('slow')
  })
  it('went offline while waiting -> slow', async () => {
    await expect(hang(true, () => setOnline(false))).resolves.toBe('slow')
  })
  it('the token is inside the 90 s refresh margin, or already expired -> slow at the time box when the caller needs an answer (onLateHang)', async () => {
    const hangWithLate = async () => {
      const p = getSessionTimeBoxed(client(() => new Promise(() => {})), { timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang: () => {} })
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      return p
    }
    localSessionExpiresAt.mockReturnValue(nowSec() + 60)
    await expect(hangWithLate()).resolves.toBe('slow')
    localSessionExpiresAt.mockReturnValue(nowSec() - 600)
    await expect(hangWithLate()).resolves.toBe('slow')
  })
  it('the token is just outside the margin -> timeout', async () => {
    localSessionExpiresAt.mockReturnValue(nowSec() + 120)
    await expect(hang()).resolves.toBe('timeout')
  })
  it('an answer is an answer, whatever the connection', async () => {
    setOnline(false)
    await expect(getSessionTimeBoxed(client(async () => ({ data: { session: null } })), { timeoutMs: 100 })).resolves.toEqual({ session: null })
  })
})

// R2-B2: a due-for-refresh token excuses a slow getSession only for auth-js's own refresh budget (GoTrueClient gives up
// retrying a refresh after ~30 s); a getSession still pending ONLINE past that is a stuck lock (expired cookie + held lock).
describe('getSessionTimeBoxed refresh budget', () => {
  const nowSec = () => Math.floor(Date.now() / 1000)
  const expired = () => localSessionExpiresAt.mockReturnValue(nowSec() - 600)
  const neverSettles = () => client(() => new Promise(() => {}))

  it('an expired token + online + never-settling getSession is a timeout once the budget has passed (not at 8 s)', async () => {
    expired()
    const p = getSessionTimeBoxed(neverSettles(), { timeoutMs: GET_SESSION_TIMEOUT_MS })
    const settled = vi.fn()
    void p.then(settled)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(settled).not.toHaveBeenCalled() // still inside the refresh budget
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS - GET_SESSION_TIMEOUT_MS)
    await expect(p).resolves.toBe('timeout')
  })
  it('an answer inside the budget is the answer', async () => {
    expired()
    let resolve!: (v: unknown) => void
    const p = getSessionTimeBoxed(client(() => new Promise((r) => { resolve = r })), { timeoutMs: GET_SESSION_TIMEOUT_MS })
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS + 5_000)
    resolve({ data: { session: { access_token: 'fresh' } } })
    await expect(p).resolves.toEqual({ session: { access_token: 'fresh' } })
  })
  it('offline at the end of the budget -> slow', async () => {
    expired()
    const p = getSessionTimeBoxed(neverSettles(), { timeoutMs: GET_SESSION_TIMEOUT_MS })
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS + 5_000)
    setOnline(false)
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
    await expect(p).resolves.toBe('slow')
  })
  it('the budget wait still ends on abort', async () => {
    expired()
    const ac = new AbortController()
    const p = getSessionTimeBoxed(neverSettles(), { timeoutMs: GET_SESSION_TIMEOUT_MS, signal: ac.signal })
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS + 1_000)
    ac.abort()
    await expect(p).resolves.toBe('aborted')
  })

  describe('onLateHang (callers that need an answer at the time box)', () => {
    const run = (getSession: () => Promise<unknown>, onLateHang: () => void) =>
      getSessionTimeBoxed(client(getSession), { timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang })
    it("answers 'slow' at 8 s, then reports the hang ONCE when the same getSession is still pending online at the budget", async () => {
      expired()
      const late = vi.fn()
      const p = run(() => new Promise(() => {}), late)
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('slow')
      expect(late).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS - GET_SESSION_TIMEOUT_MS)
      expect(late).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(late).toHaveBeenCalledTimes(1)
    })
    it('no hang when getSession settles inside the budget', async () => {
      expired()
      const late = vi.fn()
      let resolve!: (v: unknown) => void
      const p = run(() => new Promise((r) => { resolve = r }), late)
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('slow')
      resolve({ data: { session: null } })
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(late).not.toHaveBeenCalled()
    })
    it('no hang when it rejects inside the budget either', async () => {
      expired()
      const late = vi.fn()
      let reject!: (e: unknown) => void
      const p = run(() => new Promise((_r, j) => { reject = j }), late)
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await p
      reject(new Error('Lock stolen'))
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(late).not.toHaveBeenCalled()
    })
    it('no hang when the phone goes offline before the budget ends', async () => {
      expired()
      const late = vi.fn()
      const p = run(() => new Promise(() => {}), late)
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await p
      setOnline(false)
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(late).not.toHaveBeenCalled()
    })
    it('no hang when the phone was offline at the start', async () => {
      expired()
      setOnline(false)
      const late = vi.fn()
      const p = run(() => new Promise(() => {}), late)
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('slow')
      setOnline(true)
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(late).not.toHaveBeenCalled()
    })
    it("a real hang (token not due) is a plain 'timeout' at 8 s and never calls onLateHang (no duplicate record)", async () => {
      localSessionExpiresAt.mockReturnValue(nowSec() + 3600)
      const late = vi.fn()
      const p = run(() => new Promise(() => {}), late)
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('timeout')
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(late).not.toHaveBeenCalled()
    })
  })
})

describe('auth lock hang observable', () => {
  it('starts false; noteAuthLockHang flips it once, notifies once, remembers the source', async () => {
    const l = vi.fn()
    subscribeAuthLockHang(l)
    expect(getAuthLockHang()).toBe(false)
    noteAuthLockHang('upload')
    noteAuthLockHang('realtime')
    expect(getAuthLockHang()).toBe(true)
    expect(getAuthLockHangSource()).toBe('realtime')
    expect(l).toHaveBeenCalledTimes(1)
  })
  it('unsubscribe stops notifications', async () => {
    const l = vi.fn()
    subscribeAuthLockHang(l)()
    noteAuthLockHang('showcase')
    expect(l).not.toHaveBeenCalled()
  })
  it('useAuthLockHang re-renders on the first note', async () => {
    const { result } = renderHook(() => useAuthLockHang())
    expect(result.current).toBe(false)
    await act(async () => { noteAuthLockHang('visibility') })
    expect(result.current).toBe(true)
  })
})

// R3-B1: a hang recorded because a refresh outlived the 30 s budget is withdrawn when that same getSession settles.
describe('withdrawing a hang that turned out to be a slow refresh', () => {
  const expired = () => localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) - 600)

  it('a handle withdraws only its own note: the flag stays while another is outstanding, clears with the last', () => {
    const l = vi.fn()
    subscribeAuthLockHang(l)
    const a = noteAuthLockHang('upload')
    const b = noteAuthLockHang('realtime')
    expect(l).toHaveBeenCalledTimes(1)
    expect(a()).toBe(false)
    expect(getAuthLockHang()).toBe(true)
    expect(a()).toBe(false) // idempotent: a second withdraw of the same note does not eat the other one
    expect(getAuthLockHang()).toBe(true)
    expect(b()).toBe(true)
    expect(getAuthLockHang()).toBe(false)
    expect(getAuthLockHangSource()).toBeNull()
    expect(l).toHaveBeenCalledTimes(2) // set, then cleared: subscribers (the banner) see both
  })
  it('a handle from before a reset cannot clear a later note', () => {
    const old = noteAuthLockHang('upload')
    _resetAuthLockHangForTests()
    noteAuthLockHang('realtime')
    old()
    expect(getAuthLockHang()).toBe(true)
  })

  describe('onLateHang path', () => {
    it('the hang is recorded at the budget, then withdrawn when getSession resolves', async () => {
      expired()
      let resolve!: (v: unknown) => void
      const withdraw = vi.fn()
      const p = getSessionTimeBoxed(client(() => new Promise((r) => { resolve = r })), {
        timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang: () => { const w = noteAuthLockHang('upload'); return () => { withdraw(w()) } },
      })
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
      await p
      expect(getAuthLockHang()).toBe(true)
      resolve({ data: { session: null } }) // the refresh was only slow
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(false)
      expect(withdraw).toHaveBeenCalledWith(true)
    })
    it('a rejection also withdraws it', async () => {
      expired()
      let reject!: (e: unknown) => void
      const p = getSessionTimeBoxed(client(() => new Promise((_r, j) => { reject = j })), {
        timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang: () => noteAuthLockHang('upload'),
      })
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
      await p
      expect(getAuthLockHang()).toBe(true)
      reject(new Error('Lock stolen'))
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(false)
    })
    it('two outstanding hangs: one getSession settling leaves the flag up for the other', async () => {
      expired()
      const resolvers: Array<(v: unknown) => void> = []
      const call = () => getSessionTimeBoxed(client(() => new Promise((r) => { resolvers.push(r) })), {
        timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang: () => noteAuthLockHang('realtime'),
      })
      const p1 = call()
      const p2 = call()
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
      await Promise.all([p1, p2])
      expect(getAuthLockHang()).toBe(true)
      resolvers[0]({ data: { session: null } })
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(true)
      resolvers[1]({ data: { session: null } })
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(false)
    })
  })

  describe('onTimeout (every caller that records a hang on a timeout)', () => {
    const settleOne = (reject = false) => {
      let settle!: (v?: unknown) => void
      const getSession = () => new Promise((r, j) => { settle = reject ? () => j(new Error('Lock stolen')) : () => r({ data: { session: null } }) })
      return { getSession, settle: () => settle() }
    }
    const run = (getSession: () => Promise<unknown>, onTimeout: () => (() => unknown) | void) =>
      getSessionTimeBoxed(client(getSession), { timeoutMs: GET_SESSION_TIMEOUT_MS, onTimeout })

    it("budget path: 'timeout' records via onTimeout, then the same getSession resolving withdraws that note", async () => {
      expired()
      const { getSession, settle } = settleOne()
      const p = run(getSession, () => noteAuthLockHang('visibility'))
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
      await expect(p).resolves.toBe('timeout')
      expect(getAuthLockHang()).toBe(true)
      settle()
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(false)
    })
    it("R4-F1 plain path (token not due): the note is withdrawn when the same getSession resolves", async () => {
      localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
      const { getSession, settle } = settleOne()
      const p = run(getSession, () => noteAuthLockHang('realtime'))
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('timeout')
      expect(getAuthLockHang()).toBe(true)
      settle()
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(false)
    })
    it('R4-F1 plain path (expiry unreadable): a rejection withdraws it too', async () => {
      const { getSession, settle } = settleOne(true)
      const p = run(getSession, () => noteAuthLockHang('realtime'))
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('timeout')
      settle()
      await vi.advanceTimersByTimeAsync(0)
      expect(getAuthLockHang()).toBe(false)
    })
    it('R4-F1: a call that never settles keeps its note (a real hang)', async () => {
      const p = run(() => new Promise(() => {}), () => noteAuthLockHang('realtime'))
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('timeout')
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 10)
      expect(getAuthLockHang()).toBe(true)
    })
    it('with onLateHang also given, a plain timeout (token not due) uses onTimeout and never onLateHang', async () => {
      localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) + 3600)
      const late = vi.fn()
      const onTimeout = vi.fn()
      const p = getSessionTimeBoxed(client(() => new Promise(() => {})), { timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang: late, onTimeout })
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('timeout')
      await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
      expect(onTimeout).toHaveBeenCalledTimes(1)
      expect(late).not.toHaveBeenCalled()
    })
    it("not called when the call answers in time, or ends 'slow' (offline)", async () => {
      const onTimeout = vi.fn()
      await getSessionTimeBoxed(client(async () => ({ data: { session: null } })), { timeoutMs: GET_SESSION_TIMEOUT_MS, onTimeout })
      setOnline(false)
      const p = getSessionTimeBoxed(client(() => new Promise(() => {})), { timeoutMs: GET_SESSION_TIMEOUT_MS, onTimeout })
      await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
      await expect(p).resolves.toBe('slow')
      expect(onTimeout).not.toHaveBeenCalled()
    })
  })
})
