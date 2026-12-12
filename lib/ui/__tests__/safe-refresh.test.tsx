/**
 * @vitest-environment jsdom
 */
// lib/ui/__tests__/safe-refresh.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, dismiss: toastDismiss } }))

import { OFFLINE_TOAST_TEXT, PING_URL, PROBE_TIMEOUT_MS, SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT, noteServerReached, probeReachable, useSafeRefresh } from '../safe-refresh'

const fetchMock = vi.fn()
let onLine = true

beforeEach(() => {
  onLine = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockResolvedValue({ ok: true, status: 204 })
})
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
  refresh.mockReset(); toastError.mockReset(); toastDismiss.mockReset(); fetchMock.mockReset()
})

const run = (opts?: { silent?: boolean; message?: string }) => {
  const hook = renderHook(() => useSafeRefresh())
  const call = () => act(async () => hook.result.current(opts))
  return { ...hook, call }
}
type ToastOpts = { id: string; duration: number; closeButton?: boolean; action: { label: string; onClick: (e: { preventDefault: () => void }) => void } }
const lastToastOpts = () => toastError.mock.calls.at(-1)![1] as ToastOpts
const clickRetry = () => { const e = { preventDefault: vi.fn() }; lastToastOpts().action.onClick(e); return e }
const serverDown = () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

describe('probeReachable', () => {
  it('pings the tiny route with no-store', async () => {
    expect(await probeReachable()).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(PING_URL, expect.objectContaining({ cache: 'no-store' }))
  })

  it('is false without touching the network when the browser says it is offline', async () => {
    onLine = false
    expect(await probeReachable()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never throws: an online check that throws is false and the network is not touched', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => { throw new Error('navigator is gone') })
    await expect(probeReachable()).resolves.toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is false on a network error and on a non-2xx answer', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await probeReachable()).toBe(false)
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 })
    expect(await probeReachable()).toBe(false)
  })

  it('aborts and reports unreachable after the timeout', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementationOnce((_u: string, init: { signal: AbortSignal }) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
    }))
    const p = probeReachable()
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
    expect(await p).toBe(false)
  })
})

describe('useSafeRefresh', () => {
  it('refreshes once when the probe passes, with no toast', async () => {
    const { call } = run()
    expect(await call()).toBe('refreshed')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('server unreachable: no refresh, a neutral fixed-text toast with a Retry action and a close button', async () => {
    serverDown()
    const { call } = run()
    expect(await call()).toBe('unreachable')
    expect(refresh).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0][0]).toBe(OFFLINE_TOAST_TEXT)
    expect(OFFLINE_TOAST_TEXT).not.toMatch(/changes|offline/i)
    expect(lastToastOpts()).toMatchObject({ id: SAFE_REFRESH_TOAST_ID, duration: Infinity, closeButton: true, action: { label: 'Retry' } })
  })

  it('a caller can pass its own fixed wording, and Retry keeps it', async () => {
    serverDown()
    const { call } = run({ message: UNSAVED_EDITS_TOAST_TEXT })
    await call()
    expect(toastError.mock.calls[0][0]).toBe(UNSAVED_EDITS_TOAST_TEXT)
    await act(async () => { clickRetry() })
    expect(toastError.mock.calls[1][0]).toBe(UNSAVED_EDITS_TOAST_TEXT)
  })

  it('browser offline (the offline bar owns it): no toast, no refresh, but the online retry is armed and re-runs the refresh', async () => {
    onLine = false
    const add = vi.spyOn(window, 'addEventListener')
    const { call } = run()
    expect(await call()).toBe('unreachable')
    expect(toastError).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(add.mock.calls.filter(([t]) => t === 'online')).toHaveLength(1)
    onLine = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('an open toast is dismissed when the browser goes offline, and the online retry stays armed', async () => {
    serverDown()
    const { call } = run()
    await call()
    expect(toastError).toHaveBeenCalledTimes(1)
    onLine = false
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    onLine = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a Retry that finds the browser offline dismisses the open toast instead of re-showing it', async () => {
    serverDown()
    const { call } = run()
    await call()
    onLine = false
    await act(async () => { clickRetry() })
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
  })

  it('probe fails (server unreachable while navigator says online): no refresh, toast shown', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const { call } = run()
    expect(await call()).toBe('unreachable')
    expect(refresh).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('probe times out: no refresh', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_u: string, init: { signal: AbortSignal }) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
    }))
    const hook = renderHook(() => useSafeRefresh())
    let result: string | undefined
    await act(async () => {
      const p = hook.result.current()
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
      result = await p
    })
    expect(result).toBe('unreachable')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Retry re-runs the probe and refreshes once the server is back, dismissing the toast', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { call } = run()
    await call()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { clickRetry() })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
  })

  it('Retry while still down shows the same toast id again, not a second toast, and keeps sonner from closing it', async () => {
    serverDown()
    const { call } = run()
    await call()
    let ev!: { preventDefault: ReturnType<typeof vi.fn> }
    await act(async () => { ev = clickRetry() })
    expect(ev.preventDefault).toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(2)
    expect(toastError.mock.calls.every((c) => (c[1] as { id: string }).id === SAFE_REFRESH_TOAST_ID)).toBe(true)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('re-runs once on the window online event, then stops listening', async () => {
    onLine = false
    const { call } = run()
    await call()
    onLine = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('arms a single online listener however many times it fails', async () => {
    onLine = false
    const add = vi.spyOn(window, 'addEventListener')
    const { call } = run()
    await call(); await call(); await call()
    expect(add.mock.calls.filter(([t]) => t === 'online')).toHaveLength(1)
  })

  it('unmount removes the online listener and dismisses the toast', async () => {
    serverDown()
    const { call, unmount } = run()
    await call()
    unmount()
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    onLine = true
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('unmount while the probe is in flight: no toast, no listener, no refresh', async () => {
    let settle!: (r: { ok: boolean }) => void
    fetchMock.mockImplementation(() => new Promise((res) => { settle = res }))
    const add = vi.spyOn(window, 'addEventListener')
    const hook = renderHook(() => useSafeRefresh())
    let p!: Promise<string>
    await act(async () => { p = hook.result.current() })
    hook.unmount()
    await act(async () => { settle({ ok: false }) })
    expect(await p).toBe('cancelled')
    expect(toastError).not.toHaveBeenCalled()
    expect(add.mock.calls.filter(([t]) => t === 'online')).toHaveLength(0)
  })

  it('unmount while the probe is in flight and it passes: no refresh', async () => {
    let settle!: (r: { ok: boolean }) => void
    fetchMock.mockImplementation(() => new Promise((res) => { settle = res }))
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { void hook.result.current() })
    hook.unmount()
    await act(async () => { settle({ ok: true }) })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('overlapping calls share one probe and issue one refresh', async () => {
    const { result } = renderHook(() => useSafeRefresh())
    let a!: string, b!: string
    await act(async () => {
      const pa = result.current(); const pb = result.current()
      ;[a, b] = await Promise.all([pa, pb])
    })
    expect([a, b]).toEqual(['refreshed', 'refreshed'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a slow failing probe cannot re-show the toast after a faster call succeeded (no out-of-order settle)', async () => {
    // Call A hangs, call B joins it: they settle together, once, so there is no late failure after a success.
    let settle!: (r: { ok: boolean }) => void
    fetchMock.mockImplementationOnce(() => new Promise((res) => { settle = res }))
    const { result } = renderHook(() => useSafeRefresh())
    let results: string[] = []
    await act(async () => {
      const pa = result.current(); const pb = result.current()
      settle({ ok: true })
      results = await Promise.all([pa, pb])
    })
    expect(results).toEqual(['refreshed', 'refreshed'])
    expect(toastError).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a non-silent call joining a silent one in flight still gets the toast when unreachable', async () => {
    serverDown()
    const { result } = renderHook(() => useSafeRefresh())
    await act(async () => {
      const pa = result.current({ silent: true }); const pb = result.current({ message: UNSAVED_EDITS_TOAST_TEXT })
      await Promise.all([pa, pb])
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0][0]).toBe(UNSAVED_EDITS_TOAST_TEXT)
  })

  it('silent mode: unreachable shows no toast and arms no listener; reachable still refreshes', async () => {
    onLine = false
    const add = vi.spyOn(window, 'addEventListener')
    const { call } = run({ silent: true })
    expect(await call()).toBe('unreachable')
    expect(toastError).not.toHaveBeenCalled()
    expect(add.mock.calls.filter(([t]) => t === 'online')).toHaveLength(0)
    expect(refresh).not.toHaveBeenCalled()
    onLine = true
    expect(await call()).toBe('refreshed')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("two instances: a slow probe that fails after another instance's probe passed is dropped (no toast, no listener)", async () => {
    // The form's probe (non-silent) stalls; the focus instance's probe passes meanwhile; then the form's probe fails.
    let failSlow!: (e: Error) => void
    fetchMock.mockImplementationOnce(() => new Promise((_res, rej) => { failSlow = rej }))
    const add = vi.spyOn(window, 'addEventListener')
    const form = renderHook(() => useSafeRefresh())
    const focus = renderHook(() => useSafeRefresh())
    let slow!: Promise<string>
    await act(async () => { slow = form.result.current({ message: UNSAVED_EDITS_TOAST_TEXT }) })
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204 })
    await act(async () => { expect(await focus.result.current({ silent: true })).toBe('refreshed') })
    await act(async () => { failSlow(new TypeError('Failed to fetch')) })
    expect(await slow).toBe('cancelled')
    expect(toastError).not.toHaveBeenCalled()
    expect(add.mock.calls.filter(([t]) => t === 'online')).toHaveLength(0)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("a probe that starts after another instance's success and fails still shows the toast", async () => {
    const a = renderHook(() => useSafeRefresh())
    const b = renderHook(() => useSafeRefresh())
    await act(async () => { await a.result.current() })
    serverDown()
    await act(async () => { expect(await b.result.current()).toBe('unreachable') })
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('noteServerReached dismisses the toast and drops the armed online retry', async () => {
    serverDown()
    const { call } = run({ message: UNSAVED_EDITS_TOAST_TEXT })
    await call()
    expect(toastError).toHaveBeenCalledTimes(1)
    toastDismiss.mockClear()
    await act(async () => { noteServerReached() })
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('noteServerReached returns whether a recovery refresh was owed', async () => {
    // Nothing mounted / nothing pending: nothing owed.
    const idle = renderHook(() => useSafeRefresh())
    expect(noteServerReached()).toBe(false)
    idle.unmount()
    // Toast shown + online retry armed: owed once, then cleared.
    serverDown()
    const { call } = run({ message: UNSAVED_EDITS_TOAST_TEXT })
    await call()
    expect(noteServerReached()).toBe(true)
    expect(noteServerReached()).toBe(false)
  })

  it('noteServerReached after a silent failed refresh: nothing was armed or shown, so nothing is owed', async () => {
    serverDown()
    const { call } = run({ silent: true })
    await call()
    expect(noteServerReached()).toBe(false)
  })

  it('noteServerReached while a probe is in flight reports a refresh owed', async () => {
    let failSlow!: (e: Error) => void
    fetchMock.mockImplementationOnce(() => new Promise((_res, rej) => { failSlow = rej }))
    const hook = renderHook(() => useSafeRefresh())
    let p!: Promise<string>
    await act(async () => { p = hook.result.current() })
    let owed = false
    await act(async () => { owed = noteServerReached() })
    expect(owed).toBe(true)
    await act(async () => { failSlow(new TypeError('Failed to fetch')) })
    await p
  })

  it('a refresh owed after noteServerReached starts a fresh probe instead of joining the older failing one (R4-B1)', async () => {
    let failOld!: (e: Error) => void
    fetchMock.mockImplementationOnce(() => new Promise((_res, rej) => { failOld = rej }))
    const hook = renderHook(() => useSafeRefresh())
    let old!: Promise<string>
    await act(async () => { old = hook.result.current() /* non-silent: a silent probe in flight is not owed (R1-F3) */ })
    let owed = false
    await act(async () => { owed = noteServerReached() })
    expect(owed).toBe(true)
    // The owed recovery refresh: the server just answered, so a new probe (the default mock passes) must run.
    let fresh = ''
    await act(async () => { fresh = await hook.result.current({ message: UNSAVED_EDITS_TOAST_TEXT }) })
    expect(fresh).toBe('refreshed')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
    // The older probe failing afterwards is stale: no toast, no second refresh.
    await act(async () => { failOld(new TypeError('Failed to fetch')) })
    expect(await old).toBe('cancelled')
    expect(toastError).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('the armed online retry starting a probe while a Save is pending: the owed refresh after the Save returns still runs (R4-B1)', async () => {
    serverDown()
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { await hook.result.current() }) // fails: toast shown, online retry armed
    let failRetry!: (e: Error) => void
    fetchMock.mockReset()
    fetchMock.mockImplementationOnce(() => new Promise((_res, rej) => { failRetry = rej }))
    await act(async () => { window.dispatchEvent(new Event('online')) }) // the retry's probe is now in flight (the Save is pending)
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    let owed = false
    await act(async () => { owed = noteServerReached() }) // the Save returned an error
    expect(owed).toBe(true)
    let fresh = ''
    await act(async () => { fresh = await hook.result.current({ message: UNSAVED_EDITS_TOAST_TEXT }) })
    expect(fresh).toBe('refreshed')
    expect(refresh).toHaveBeenCalledTimes(1)
    await act(async () => { failRetry(new TypeError('Failed to fetch')) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("noteServerReached while a probe is in flight: that probe's failure is dropped", async () => {
    let failSlow!: (e: Error) => void
    fetchMock.mockImplementationOnce(() => new Promise((_res, rej) => { failSlow = rej }))
    const hook = renderHook(() => useSafeRefresh())
    let p!: Promise<string>
    await act(async () => { p = hook.result.current() })
    await act(async () => { noteServerReached() })
    await act(async () => { failSlow(new TypeError('Failed to fetch')) })
    expect(await p).toBe('cancelled')
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('useSafeRefresh skipIf / onRefreshed (a caller-owned deferral)', () => {
  it('skipIf false: refreshes as usual and reports it through onRefreshed', async () => {
    const onRefreshed = vi.fn()
    const hook = renderHook(() => useSafeRefresh())
    let r = ''
    await act(async () => { r = await hook.result.current({ skipIf: () => false, onRefreshed }) })
    expect(r).toBe('refreshed')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onRefreshed).toHaveBeenCalledTimes(1)
  })

  it('skipIf true when the probe passes: no refresh, no toast, nothing armed, result skipped', async () => {
    const onRefreshed = vi.fn()
    const add = vi.spyOn(window, 'addEventListener')
    const hook = renderHook(() => useSafeRefresh())
    let r = ''
    await act(async () => { r = await hook.result.current({ skipIf: () => true, onRefreshed }) })
    expect(r).toBe('skipped')
    expect(refresh).not.toHaveBeenCalled()
    expect(onRefreshed).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
    expect(add.mock.calls.filter(([t]) => t === 'online')).toHaveLength(0)
  })

  it('skipIf true when the probe fails: no toast and nothing armed either (the refresh stays owed to the caller)', async () => {
    serverDown()
    const hook = renderHook(() => useSafeRefresh())
    let r = ''
    await act(async () => { r = await hook.result.current({ skipIf: () => true }) })
    expect(r).toBe('skipped')
    expect(toastError).not.toHaveBeenCalled()
    expect(noteServerReached()).toBe(false) // nothing owed in the hook: the caller tracks it
  })

  it('the guard is read when the probe settles, not when it started', async () => {
    let release!: () => void
    fetchMock.mockImplementationOnce(() => new Promise((res) => { release = () => res({ ok: true, status: 204 }) }))
    let skip = false
    const hook = renderHook(() => useSafeRefresh())
    let p!: Promise<string>
    await act(async () => { p = hook.result.current({ skipIf: () => skip }) })
    skip = true // the dialog opened while the probe was in flight
    await act(async () => { release() })
    expect(await p).toBe('skipped')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Retry keeps the guard: skipped while it holds, and the next call after it lifts refreshes', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    let skip = false
    const onRefreshed = vi.fn()
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { await hook.result.current({ skipIf: () => skip, onRefreshed }) })
    expect(toastError).toHaveBeenCalledTimes(1)
    skip = true
    await act(async () => { clickRetry() })
    expect(refresh).not.toHaveBeenCalled()
    expect(onRefreshed).not.toHaveBeenCalled()
    expect(toastDismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    skip = false
    await act(async () => { await hook.result.current({ skipIf: () => skip, onRefreshed }) })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onRefreshed).toHaveBeenCalledTimes(1)
  })

  it('the online retry keeps the guard, and one that runs after it lifted refreshes and reports onRefreshed', async () => {
    onLine = false
    let skip = true
    const onRefreshed = vi.fn()
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { await hook.result.current({ skipIf: () => skip, onRefreshed }) })
    onLine = true
    // skipIf already true on the first call: nothing was armed, so the online event does nothing.
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).not.toHaveBeenCalled()
    // Armed while the guard was down, then the guard rises before the event.
    skip = false; onLine = false
    await act(async () => { await hook.result.current({ skipIf: () => skip, onRefreshed }) })
    skip = true; onLine = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).not.toHaveBeenCalled()
    expect(onRefreshed).not.toHaveBeenCalled()
    skip = false
    await act(async () => { await hook.result.current({ skipIf: () => skip, onRefreshed }) })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onRefreshed).toHaveBeenCalledTimes(1)
  })

  it('a retry that lands after the guard lifted refreshes and reports through onRefreshed', async () => {
    onLine = false
    const onRefreshed = vi.fn()
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { await hook.result.current({ skipIf: () => false, onRefreshed }) })
    expect(refresh).not.toHaveBeenCalled()
    onLine = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onRefreshed).toHaveBeenCalledTimes(1)
  })

  it('a joining call without a guard lifts it; two guards both have to say skip', async () => {
    let release!: () => void
    fetchMock.mockImplementationOnce(() => new Promise((res) => { release = () => res({ ok: true, status: 204 }) }))
    const hook = renderHook(() => useSafeRefresh())
    let p1!: Promise<string>, p2!: Promise<string>
    await act(async () => { p1 = hook.result.current({ skipIf: () => true }); p2 = hook.result.current() })
    await act(async () => { release() })
    expect(await p1).toBe('refreshed')
    expect(await p2).toBe('refreshed')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('startTransition (#2184: the caller\'s pending state spans the round trip)', () => {
  // A stand-in for React's startTransition that records whether its callback is running.
  const makeStarter = () => {
    const state = { inside: false, calls: 0 }
    const start = (cb: () => void) => { state.calls++; state.inside = true; try { cb() } finally { state.inside = false } }
    return { state, start }
  }

  it('runs router.refresh() and onRefreshed inside the passed transition, after the probe', async () => {
    const { state, start } = makeStarter()
    const insideAt: boolean[] = []
    refresh.mockImplementation(() => { insideAt.push(state.inside) })
    const onRefreshed = vi.fn(() => { insideAt.push(state.inside) })
    const { call } = (() => { const h = renderHook(() => useSafeRefresh()); return { call: () => act(async () => h.result.current({ onRefreshed, startTransition: start })) } })()
    await call()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(state.calls).toBe(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onRefreshed).toHaveBeenCalledTimes(1)
    expect(insideAt).toEqual([true, true])
  })

  it('unreachable: no refresh, no callback and the transition is never entered', async () => {
    serverDown()
    const { state, start } = makeStarter()
    const onRefreshed = vi.fn()
    const hook = renderHook(() => useSafeRefresh())
    let result: string | undefined
    await act(async () => { result = await hook.result.current({ onRefreshed, startTransition: start }) })
    expect(result).toBe('unreachable')
    expect(state.calls).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
    expect(onRefreshed).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('without a transition the refresh and callback run directly, as before', async () => {
    const onRefreshed = vi.fn()
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { await hook.result.current({ onRefreshed }) })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onRefreshed).toHaveBeenCalledTimes(1)
  })

  it('overlapping callers each hold their own transition: one refresh, nested inside both', async () => {
    let release!: () => void
    fetchMock.mockImplementationOnce(() => new Promise((res) => { release = () => res({ ok: true, status: 204 }) }))
    const a = makeStarter(), b = makeStarter()
    let insideBoth: boolean | null = null
    refresh.mockImplementation(() => { insideBoth = a.state.inside && b.state.inside })
    const hook = renderHook(() => useSafeRefresh())
    let p1!: Promise<string>, p2!: Promise<string>
    await act(async () => {
      p1 = hook.result.current({ startTransition: a.start })
      p2 = hook.result.current({ startTransition: b.start })
    })
    await act(async () => { release() })
    await p1; await p2
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(insideBoth).toBe(true)
  })

  it('the toast\'s Retry keeps the caller\'s transition', async () => {
    serverDown()
    const { state, start } = makeStarter()
    const hook = renderHook(() => useSafeRefresh())
    await act(async () => { await hook.result.current({ startTransition: start }) })
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    await act(async () => { clickRetry() })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(state.calls).toBe(1)
  })
})
