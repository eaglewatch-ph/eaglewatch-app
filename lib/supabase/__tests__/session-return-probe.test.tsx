/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'

const { getSession, addBreadcrumbLazy, reportUploadRecovery } = vi.hoisted(() => ({
  getSession: vi.fn(), addBreadcrumbLazy: vi.fn(), reportUploadRecovery: vi.fn(),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getSession } }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))
const { localSessionExpiresAt } = vi.hoisted(() => ({ localSessionExpiresAt: vi.fn<() => number | null>(() => null) }))
vi.mock('@/lib/offline/session-cookie', () => ({ localSessionExpiresAt }))

import {
  VISIBILITY_PROBE_MIN_HIDDEN_MS, _resetSessionProbeForTests, useSessionProbeOnReturn,
} from '@/lib/supabase/session-return-probe'
import { GET_SESSION_TIMEOUT_MS, REFRESH_BUDGET_MS, _resetAuthLockHangForTests, getAuthLockHang, getAuthLockHangSource, noteAuthLockHang } from '@/lib/supabase/auth-lock-health'
import { resetUploadTokenState, shouldSkipBrowserSession } from '@/lib/storage/upload-token-client'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  getSession.mockReset()
  addBreadcrumbLazy.mockReset()
  reportUploadRecovery.mockReset()
  _resetAuthLockHangForTests()
  _resetSessionProbeForTests()
  resetUploadTokenState()
  localSessionExpiresAt.mockReturnValue(null)
  setVisibility('visible')
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })
const setOnline = (v: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(v)

const hideFor = async (ms: number) => { setVisibility('hidden'); await vi.advanceTimersByTimeAsync(ms); setVisibility('visible') }

describe('useSessionProbeOnReturn', () => {
  it('a short hide runs no probe', async () => {
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS - 1000)
    expect(getSession).not.toHaveBeenCalled()
  })

  it('a long hide runs ONE probe; success changes nothing (no refreshSession, no banner state, no tag)', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't' } } })
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    expect(getSession).toHaveBeenCalledTimes(1)
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
    expect(reportUploadRecovery).not.toHaveBeenCalled()
  })

  it('a signed-out page (null session) is fine: nothing happens', async () => {
    getSession.mockResolvedValue({ data: { session: null } })
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    expect(getAuthLockHang()).toBe(false)
    expect(reportUploadRecovery).not.toHaveBeenCalled()
  })

  it('a hang opens the upload skip window, flags the banner state (source visibility) and reports the tag', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    expect(getAuthLockHang()).toBe(false) // not yet: the probe is still inside its time box
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(shouldSkipBrowserSession()).toBe(true)
    expect(getAuthLockHang()).toBe(true)
    expect(getAuthLockHangSource()).toBe('visibility')
    expect(reportUploadRecovery).toHaveBeenCalledWith('visibility_probe_timeout')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'visibility:probe-timeout')
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('visibility_probe_hang_recovered') // a call that never settles is a real hang
  })

  it('offline: the probe does not even run', async () => {
    setOnline(false)
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getSession).not.toHaveBeenCalled()
    expect(getAuthLockHang()).toBe(false)
  })

  it('going offline during the time box: the timeout is not a lock hang (no flag, no skip window, no tag)', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    setOnline(false)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
    expect(reportUploadRecovery).not.toHaveBeenCalled()
  })

  it('a token due for refresh makes a slow getSession a refresh in flight, not a hang', async () => {
    localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) + 30)
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
    expect(reportUploadRecovery).not.toHaveBeenCalled()
  })

  it('probes never overlap: a second long return while one is still running starts nothing', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    // Jump the wall clock without letting timers run, so probe A is still inside its time box at the second return.
    const jumpHidden = () => { setVisibility('hidden'); vi.setSystemTime(Date.now() + VISIBILITY_PROBE_MIN_HIDDEN_MS + 1); setVisibility('visible') }
    jumpHidden()
    jumpHidden()
    expect(getSession).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS) // A times out, the latch is released
    jumpHidden()
    expect(getSession).toHaveBeenCalledTimes(2)
  })
})

// R2-B2: an expired token excuses the probe only for auth-js's refresh budget.
describe('probe with an expired token and a stuck lock', () => {
  it('online + expired + never settles -> a hang once the refresh budget has passed (not at the 8 s time box)', async () => {
    localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) - 600)
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(false)
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS - GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(getAuthLockHangSource()).toBe('visibility')
    expect(shouldSkipBrowserSession()).toBe(true)
    expect(reportUploadRecovery).toHaveBeenCalledWith('visibility_probe_timeout')
  })
})

// R2-F2: a probe that could not run (or proved nothing) because the phone was offline runs once when the signal returns.
describe('probe deferred until the connection returns', () => {
  const goOnline = () => { setOnline(true); window.dispatchEvent(new Event('online')) }

  it('skipped while offline -> runs once on the online event', async () => {
    setOnline(false)
    getSession.mockReturnValue(new Promise(() => {}))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    expect(getSession).not.toHaveBeenCalled()
    goOnline()
    expect(getSession).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(true) // the stuck lock is found without waiting for an upload to stall
    expect(getAuthLockHangSource()).toBe('visibility')
    window.dispatchEvent(new Event('online'))
    expect(getSession).toHaveBeenCalledTimes(1) // consumed: a second online event does not re-probe
  })

  it('ended slow because the phone went offline during the time box -> runs again on the online event', async () => {
    getSession.mockResolvedValueOnce(new Promise(() => {})).mockResolvedValue({ data: { session: null } })
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    setOnline(false)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(false)
    goOnline()
    expect(getSession).toHaveBeenCalledTimes(2)
  })

  it('no pending probe -> the online event does nothing', async () => {
    getSession.mockResolvedValue({ data: { session: null } })
    renderHook(() => useSessionProbeOnReturn())
    window.dispatchEvent(new Event('online'))
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    expect(getSession).toHaveBeenCalledTimes(1) // only the visibility probe
    window.dispatchEvent(new Event('online'))
    expect(getSession).toHaveBeenCalledTimes(1)
  })

  it('unmount removes the online listener', async () => {
    setOnline(false)
    const { unmount } = renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    unmount()
    goOnline()
    expect(getSession).not.toHaveBeenCalled()
  })
})

// R3-B1: a refresh that was only slow (settles after the 30 s budget) withdraws the hang and the upload skip window.
describe('probe hang withdrawn when the slow getSession finally settles', () => {
  const expired = () => localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) - 600)
  const settleAfterBudget = async (settle: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void) => {
    expired()
    let resolve!: (v: unknown) => void
    let reject!: (e: unknown) => void
    getSession.mockReturnValue(new Promise((r, j) => { resolve = r; reject = j }))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(shouldSkipBrowserSession()).toBe(true)
    settle(resolve, reject)
    await vi.advanceTimersByTimeAsync(0)
  }

  it('resolves late -> flag cleared (banner hides) and skip window cleared', async () => {
    await settleAfterBudget((resolve) => resolve({ data: { session: { access_token: 't' } } }))
    expect(reportUploadRecovery).toHaveBeenCalledWith('visibility_probe_hang_recovered')
    expect(getAuthLockHang()).toBe(false)
    expect(getAuthLockHangSource()).toBeNull()
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it('rejects late -> also cleared', async () => {
    await settleAfterBudget((_resolve, reject) => reject(new Error('Lock stolen')))
    expect(reportUploadRecovery).toHaveBeenCalledWith('visibility_probe_hang_recovered')
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it("does not clear a hang another caller recorded for a call that is still pending", async () => {
    const other = noteAuthLockHang('realtime')
    await settleAfterBudget((resolve) => resolve({ data: { session: null } }))
    expect(getAuthLockHang()).toBe(true) // the realtime feed's hang is still outstanding
    expect(shouldSkipBrowserSession()).toBe(true)
    other()
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false) // R4-F3: the feed's note was the last one out, and still closes the window
  })
  it('R4-F1: a plain timeout (token not due) is withdrawn too when the probe getSession settles later', async () => {
    let resolve!: (v: unknown) => void
    getSession.mockReturnValue(new Promise((r) => { resolve = r }))
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS)
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(shouldSkipBrowserSession()).toBe(true)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('visibility_probe_hang_recovered')
    resolve({ data: { session: null } })
    await vi.advanceTimersByTimeAsync(0)
    expect(reportUploadRecovery).toHaveBeenCalledWith('visibility_probe_hang_recovered')
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
  })
})

// R3-F1: the 'online' event must not run the owed probe while the tab is hidden; the next return to visible does.
describe('deferred probe waits for a visible tab', () => {
  const goOnline = () => { setOnline(true); window.dispatchEvent(new Event('online')) }

  it("offline return, hide, 'online' while hidden -> no getSession; show -> exactly one probe", async () => {
    setOnline(false)
    getSession.mockResolvedValue({ data: { session: null } })
    renderHook(() => useSessionProbeOnReturn())
    await hideFor(VISIBILITY_PROBE_MIN_HIDDEN_MS) // skipped: offline, owed
    setVisibility('hidden')
    goOnline()
    expect(getSession).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000) // a short hide: the 30 s rule alone would not probe
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession).toHaveBeenCalledTimes(1)
    setVisibility('hidden')
    setVisibility('visible')
    expect(getSession).toHaveBeenCalledTimes(1) // consumed
  })
})
