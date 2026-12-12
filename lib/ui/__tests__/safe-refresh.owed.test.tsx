/**
 * @vitest-environment jsdom
 */
// lib/ui/__tests__/safe-refresh.owed.test.tsx
// A refresh an instance OWED when it unmounted (toast shown, online retry armed, or refresh in flight) is handed off to a module-level flag:
// components/offline/SafeRefreshSettler.tsx (always mounted in app/dashboard/layout.tsx) settles it with ONE silent refresh; with no settler
// mounted the next instance that mounts does; noteServerReached() reports it. Issue #1967.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, dismiss: toastDismiss } }))

import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'
import { noteServerReached, useSafeRefresh } from '../safe-refresh'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

let ping: ReturnType<typeof stubPing>
let onLine = true
beforeEach(() => {
  onLine = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine)
  ping = stubPing()
})
afterEach(() => {
  cleanup(); resetSafeRefresh()
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  refresh.mockReset(); toastError.mockReset(); toastDismiss.mockReset()
})

/** A form instance whose save was rejected with the server down: the toast is up and the online retry is armed. */
async function owingInstance() {
  ping.setReachable(false)
  const hook = renderHook(() => useSafeRefresh())
  await act(async () => { await hook.result.current({ message: 'unsaved' }) })
  expect(toastError).toHaveBeenCalledTimes(1)
  return hook
}
const setVisibility = (state: 'visible' | 'hidden') => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('an owed refresh survives the unmount of the instance that owed it', () => {
  it('the settler refreshes ONCE when the server is reachable again, silently', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount() // the dialog closed
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) }) // the settler tries at once: server still down
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await expectRefreshed(refresh, 1)
    // settled: a second trigger does nothing
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await expectRefreshed(refresh, 1)
    expect(toastError).toHaveBeenCalledTimes(1) // only the original instance's toast; the settler is silent
    expect(noteServerReached()).toBe(false)
  })

  it('refreshes right away when the server answers (a dialog that closed with its refresh in flight)', async () => {
    render(<SafeRefreshSettler />)
    const hook = renderHook(() => useSafeRefresh())
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    let p!: Promise<unknown>
    await act(async () => { p = hook.result.current() })
    hook.unmount() // closes before the probe settled: its own result is dropped ('cancelled')
    await act(async () => { answerPing(); await p })
    await expectRefreshed(refresh, 1) // the settler ran it
    expect(toastError).not.toHaveBeenCalled()
  })

  it('a SILENT refresh in flight at unmount owes nothing: no hand-off, the settler does not refresh', async () => {
    render(<SafeRefreshSettler />)
    const hook = renderHook(() => useSafeRefresh())
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    let p!: Promise<unknown>
    await act(async () => { p = hook.result.current({ silent: true }) }) // a background refresher
    hook.unmount() // the user navigated away before its probe settled: its own result is dropped ('cancelled')
    await act(async () => { answerPing(); await p })
    await expectNotRefreshed(refresh)
    expect(noteServerReached()).toBe(false)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('offline: settles when the browser reports online', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    onLine = false
    hook.unmount()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(refresh).not.toHaveBeenCalled()
    onLine = true; ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await expectRefreshed(refresh, 1)
  })

  it('settles when the tab becomes visible again (hidden does nothing)', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount()
    ping.setReachable(true)
    await act(async () => { setVisibility('hidden') })
    await expectNotRefreshed(refresh) // the attempt on hand-off already ran while the server was still down; hidden is no trigger
    await act(async () => { setVisibility('visible') })
    await expectRefreshed(refresh, 1)
  })

  it('the unmounted instance has no side effects: no toast shown after it, its own online retry is gone', async () => {
    const hook = await owingInstance() // no settler mounted here
    hook.unmount()
    expect(toastDismiss).toHaveBeenCalled()
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await expectNotRefreshed(refresh)
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('refresh() CALLED after the unmount is handed to the settler (no probe of its own, nothing dropped)', async () => {
    render(<SafeRefreshSettler />)
    const hook = renderHook(() => useSafeRefresh())
    const call = hook.result.current
    hook.unmount() // e.g. the optimistic move removed the row whose action is still in flight
    const pingsBefore = ping.pings()
    let result: unknown
    await act(async () => { result = await call({ message: 'unsaved' }) })
    expect(result).toBe('cancelled')
    await expectRefreshed(refresh, 1) // the settler ran the owed refresh, silently
    expect(ping.pings()).toBe(pingsBefore + 1) // the settler's probe only: the dead instance did not probe
    expect(toastError).not.toHaveBeenCalled()
  })

  it('a SILENT refresh() called after the unmount owes nothing: no hand-off', async () => {
    render(<SafeRefreshSettler />)
    const hook = renderHook(() => useSafeRefresh())
    const call = hook.result.current
    hook.unmount()
    let result: unknown
    await act(async () => { result = await call({ silent: true }) })
    expect(result).toBe('cancelled')
    await expectNotRefreshed(refresh)
    expect(noteServerReached()).toBe(false)
  })

  it('an instance that unmounts MID-probe is handed off exactly once (the cleanup), not again when its probe lands', async () => {
    render(<SafeRefreshSettler />)
    ping.setReachable(false)
    const hook = renderHook(() => useSafeRefresh())
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: false, status: 503 }) })) // a slow probe that then fails
    let p!: Promise<unknown>
    await act(async () => { p = hook.result.current({ message: 'unsaved' }) })
    hook.unmount() // the cleanup hands the in-flight refresh off: the settler tries once (the server is down)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    const pingsAfterHandOff = ping.pings()
    expect(pingsAfterHandOff).toBe(2) // the instance's own probe + the settler's one attempt
    await act(async () => { answerPing(); await p })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(ping.pings()).toBe(pingsAfterHandOff) // no second hand-off, so no second settler attempt
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await expectRefreshed(refresh, 1)
  })
})

describe('noteServerReached', () => {
  it('returns true once for a refresh a now-unmounted instance owed, then false', async () => {
    const hook = await owingInstance()
    hook.unmount()
    expect(noteServerReached()).toBe(true) // the caller's returned error did not revalidate: it refreshes itself
    expect(noteServerReached()).toBe(false)
  })

  it('a mounted instance with a SILENT refresh in flight owes nothing; a non-silent one in flight does', async () => {
    const hook = renderHook(() => useSafeRefresh())
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    let p!: Promise<unknown>
    await act(async () => { p = hook.result.current({ silent: true }) }) // SettingsFocusRefresh's shape
    expect(noteServerReached()).toBe(false) // a save returned meanwhile: nothing was owed
    await act(async () => { answerPing(); await p })
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) }))
    await act(async () => { p = hook.result.current() }) // non-silent: a recovery refresh
    expect(noteServerReached()).toBe(true)
    await act(async () => { answerPing(); await p })
  })

  it('a refresh handed off and then reported through noteServerReached is not run again by a later instance', async () => {
    const hook = await owingInstance()
    hook.unmount()
    expect(noteServerReached()).toBe(true)
    ping.setReachable(true)
    renderHook(() => useSafeRefresh())
    await expectNotRefreshed(refresh)
  })
})

describe('who settles it', () => {
  it('no settler mounted: the next instance that mounts settles it, silently and once', async () => {
    const hook = await owingInstance()
    hook.unmount()
    ping.setReachable(true)
    renderHook(() => useSafeRefresh())
    await expectRefreshed(refresh, 1)
    expect(toastError).toHaveBeenCalledTimes(1)
    renderHook(() => useSafeRefresh()) // another one: nothing owed any more
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('with a settler mounted, a new instance leaves the flag to it: one refresh, not two', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    ping.setReachable(true)
    renderHook(() => useSafeRefresh())
    renderHook(() => useSafeRefresh())
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await expectRefreshed(refresh, 1)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a settler that mounts after the hand-off settles it', async () => {
    const hook = await owingInstance()
    hook.unmount()
    ping.setReachable(true)
    render(<SafeRefreshSettler />)
    await expectRefreshed(refresh, 1)
  })

  it('nothing owed: the settler never refreshes or probes', async () => {
    render(<SafeRefreshSettler />)
    const hook = renderHook(() => useSafeRefresh())
    hook.unmount() // idle instance
    await act(async () => { window.dispatchEvent(new Event('online')); setVisibility('visible') })
    await expectNotRefreshed(refresh)
    expect(ping.pings()).toBe(0)
  })
})

describe('the settler keeps trying while the tab is visible and the browser stays online (no `online` event comes)', () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  beforeEach(() => { vi.useFakeTimers(); setVisibility('visible') })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('settles on the 5 s backoff once the server is back, then stops (cleared when settled)', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount()
    await advance(0) // the hand-off attempt: server still down
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true) // the browser never went offline: no `online` event
    await advance(4_000)
    expect(refresh).not.toHaveBeenCalled()
    await advance(1_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    const pings = ping.pings()
    await advance(10 * 60_000)
    expect(refresh).toHaveBeenCalledTimes(1) // settled: nothing scheduled
    expect(ping.pings()).toBe(pings)
    expect(noteServerReached()).toBe(false)
  })

  it('backs off 5 s, 15 s, then keeps retrying every 60 s until the server answers, then settles', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount()
    await advance(0)
    const base = ping.pings()
    await advance(5_000)
    expect(ping.pings()).toBe(base + 1)
    await advance(15_000)
    expect(ping.pings()).toBe(base + 2)
    await advance(60_000)
    expect(ping.pings()).toBe(base + 3)
    await advance(60_000) // past the 3rd failure: it does not give up, it repeats the last delay
    expect(ping.pings()).toBe(base + 4)
    await advance(59_000)
    expect(ping.pings()).toBe(base + 4)
    await advance(1_000)
    expect(ping.pings()).toBe(base + 5)
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true) // no `online` event: the browser never went offline
    await advance(60_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    const pings = ping.pings()
    await advance(10 * 60_000)
    expect(ping.pings()).toBe(pings) // settled: nothing scheduled
    expect(noteServerReached()).toBe(false)
  })

  it('unmounting the settler clears the 60 s repeat too', async () => {
    const settler = render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount()
    await advance(0)
    await advance(5_000 + 15_000 + 60_000 + 60_000) // into the repeating stage
    const pings = ping.pings()
    settler.unmount()
    ping.setReachable(true)
    await advance(10 * 60_000)
    expect(ping.pings()).toBe(pings)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('unmounting the settler clears the backoff', async () => {
    const settler = render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    hook.unmount()
    await advance(0)
    const base = ping.pings()
    settler.unmount()
    ping.setReachable(true)
    await advance(10 * 60_000)
    expect(ping.pings()).toBe(base)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a hidden tab or an offline browser does not poll (their own triggers cover them)', async () => {
    render(<SafeRefreshSettler />)
    const hook = await owingInstance()
    setVisibility('hidden')
    hook.unmount()
    await advance(0)
    const base = ping.pings()
    await advance(10 * 60_000)
    expect(ping.pings()).toBe(base)
    ping.setReachable(true)
    await act(async () => { setVisibility('visible') })
    await advance(0)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a stale in-flight settle probe that ends cancelled is re-attempted', async () => {
    render(<SafeRefreshSettler />)
    const first = await owingInstance()
    let failPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((_, reject) => { failPing = () => reject(new TypeError('Failed to fetch')) }))
    first.unmount() // hand-off: the settler's probe starts and hangs
    await advance(0)
    expect(failPing).toBeTypeOf('function')
    await act(async () => { noteServerReached() }) // the server answered something else: that probe is now stale
    const second = renderHook(() => useSafeRefresh())
    await act(async () => { await second.result.current({ message: 'unsaved' }) }) // owes again (server still down)
    second.unmount() // hand-off again: joins the stale in-flight settle
    await act(async () => { failPing() })
    await advance(0) // the stale probe ends 'cancelled' and nothing refreshed
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await advance(5_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
