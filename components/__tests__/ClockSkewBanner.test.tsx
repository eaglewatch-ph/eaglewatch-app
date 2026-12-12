// components/__tests__/ClockSkewBanner.test.tsx
//
// End-to-end coverage of the clock-skew banner: <TodayProvider> does the
// measuring (lib/datetime/today-context.tsx), <ClockSkewBanner> does the
// rendering. Tested together because the interesting behaviour — confirm
// before trusting a skewed-looking anchor, re-measure on bfcache restore,
// never trust a failed/garbage fetch — lives in the provider, and the banner
// is the only observable surface for it.
//
// Device clock is held fixed via `Date.now` spy (not vi.useFakeTimers) so
// @testing-library's `waitFor` can use REAL timers to await the fetch
// microtask chain — the midnight-rollover ticking is covered separately in
// lib/datetime/__tests__/today-context.test.tsx and isn't exercised here.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, cleanup } from '@testing-library/react'
import { TodayProvider } from '@/lib/datetime/today-context'
import { persistClockOffset } from '@/lib/datetime/clock-offset-storage'
import { ClockSkewBanner } from '../ClockSkewBanner'

const DEVICE_NOW = Date.parse('2026-10-02T12:00:00Z')

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: () => Promise.resolve(body) } as Response
}

function renderBanner(today: string, nowMs: number) {
  return render(
    <TodayProvider today={today} nowMs={nowMs}>
      <ClockSkewBanner />
    </TodayProvider>,
  )
}

/** JSX for a `rerender(...)` call — same shape `render` above uses, for
 *  simulating a layout re-render (router.refresh() / revalidatePath) that
 *  hands the provider a fresh (today, nowMs) server pair. */
function providerTree(today: string, nowMs: number) {
  return (
    <TodayProvider today={today} nowMs={nowMs}>
      <ClockSkewBanner />
    </TodayProvider>
  )
}

let dateSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  dateSpy = vi.spyOn(Date, 'now').mockReturnValue(DEVICE_NOW)
  window.sessionStorage.clear()
  window.localStorage.clear() // a confirm persists the clock offset; it must not leak into the next test
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ClockSkewBanner', () => {
  it('(a) shows "10 min behind" when the server is 10 min ahead and /api/time confirms it', async () => {
    const tenMin = 10 * 60_000
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW + tenMin }))
    vi.stubGlobal('fetch', fetchMock)

    renderBanner('2026-10-02', DEVICE_NOW + tenMin)

    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
    expect(screen.getByRole('status').textContent).toContain('10 min')
    expect(screen.getByRole('status').textContent).toContain('behind')
    expect(fetchMock).toHaveBeenCalledWith('/api/time', expect.objectContaining({ cache: 'no-store' }))
  })

  it('STICKY-CONFIRMED-SKEW FIX: a fresh re-render that re-anchors as OK clears a previously-confirmed banner, with no extra fetch', async () => {
    const tenMin = 10 * 60_000
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW + tenMin }))
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = renderBanner('2026-10-02', DEVICE_NOW + tenMin)
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // The user fixed their clock (or this was a false alarm): the layout
    // re-renders (router.refresh() / revalidatePath) with a FRESH
    // getRequestNow() pair that now agrees with the device exactly.
    rerender(providerTree('2026-10-02', DEVICE_NOW))

    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    // A fresh OK anchor needs no confirmation round trip — only a SKEWED
    // anchor ever pays for one.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('STICKY-CONFIRMED-SKEW FIX: a confirm in flight when the anchor re-renders OK must not resurrect the banner once it lands', async () => {
    type Resolver = (v: Response) => void
    let resolveFetch!: Resolver
    const pending = new Promise<Response>((r) => { resolveFetch = r })
    // R4-B1: nothing is stored yet, so the fine re-render makes the daily measurement due and starts a second confirm (the
    // server says fine); the first one, superseded, still must not resurrect the banner when it lands.
    const fetchMock = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW }))
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = renderBanner('2026-10-02', DEVICE_NOW + 20 * 60_000) // skewed anchor → confirm fires, still pending
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    // Before that confirm resolves, a fresh render says the clock is fine.
    rerender(providerTree('2026-10-02', DEVICE_NOW))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()

    // The stale confirm FINALLY resolves, reporting the old (now superseded) skew.
    resolveFetch(jsonResponse({ nowMs: DEVICE_NOW + 20 * 60_000 }))
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('CONFIRM COOLDOWN: a persistently skewed device does not re-fetch within 5 minutes of its last confirm, and does after', async () => {
    const tenMin = 10 * 60_000
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW + tenMin }))
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = renderBanner('2026-10-02', DEVICE_NOW + tenMin)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())

    // 1 minute later (device time), still skewed, layout re-renders again —
    // well within the 5-minute cooldown since the last CONFIRMED read.
    dateSpy.mockReturnValue(DEVICE_NOW + 60_000)
    rerender(providerTree('2026-10-02', DEVICE_NOW + 60_000 + tenMin))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1) // reused the confirmed value, no new round trip
    expect(screen.getByRole('status')).toBeInTheDocument()

    // 6 minutes later (device time) — past the cooldown — still skewed.
    dateSpy.mockReturnValue(DEVICE_NOW + 6 * 60_000)
    rerender(providerTree('2026-10-02', DEVICE_NOW + 6 * 60_000 + tenMin))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('(b) a 2-minute skew shows no banner and never calls /api/time (fresh stored measurement, R4-B1)', async () => {
    persistClockOffset(0, DEVICE_NOW - 60_000)
    const twoMin = 2 * 60_000
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    renderBanner('2026-10-02', DEVICE_NOW + twoMin)

    // Give any (wrongly-fired) effect a chance to run before asserting the negative.
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('(c) a stale RSC anchor (1h old) that /api/time shows is actually fine → no banner', async () => {
    // The server pair is from an hour ago (as if served by a bfcache replay),
    // so the raw anchor looks like a 1h skew — but the device's ACTUAL clock,
    // probed live, agrees with the server exactly.
    const staleNowMs = DEVICE_NOW - 60 * 60_000
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW }))
    vi.stubGlobal('fetch', fetchMock)

    renderBanner('2026-10-02', staleNowMs)

    // The confirm round trip must actually happen (this is the behaviour a
    // "trust the anchor, skip the fetch" mutant would delete).
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    // ...and settle on "no skew" rather than the stale anchor's "1h".
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('(d) pageshow: persisted re-measures and the banner tracks the new read; non-persisted does not fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW }))
    vi.stubGlobal('fetch', fetchMock)

    // Small skew with a fresh stored measurement (R4-B1) → no initial fetch.
    persistClockOffset(0, DEVICE_NOW - 60_000)
    renderBanner('2026-10-02', DEVICE_NOW + 60_000)
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()

    // Ordinary (non-bfcache) pageshow — must not trigger a fetch.
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'))
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // bfcache restore, and the device is now badly skewed.
    fetchMock.mockResolvedValueOnce(jsonResponse({ nowMs: DEVICE_NOW + 20 * 60_000 }))
    await act(async () => {
      const ev = new Event('pageshow') as PageTransitionEvent
      Object.defineProperty(ev, 'persisted', { value: true })
      window.dispatchEvent(ev)
    })
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
    expect(screen.getByRole('status').textContent).toContain('20 min')

    // A second bfcache restore reporting the clock is fine again clears it.
    fetchMock.mockResolvedValueOnce(jsonResponse({ nowMs: DEVICE_NOW }))
    await act(async () => {
      const ev = new Event('pageshow') as PageTransitionEvent
      Object.defineProperty(ev, 'persisted', { value: true })
      window.dispatchEvent(ev)
    })
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('out-of-order guard: a slow FIRST request resolving after a fast SECOND request must not overwrite it', async () => {
    // The mount-time confirm (seq 1) is slow; a pageshow re-measure (seq 2)
    // fires before it resolves and comes back FAST. The late seq-1 result
    // must be discarded, not stomp the seq-2 state once it finally arrives.
    type Resolver = (v: Response) => void
    let resolveFirst!: Resolver
    let resolveSecond!: Resolver
    const first = new Promise<Response>((r) => { resolveFirst = r })
    const second = new Promise<Response>((r) => { resolveSecond = r })
    const fetchMock = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second)
    vi.stubGlobal('fetch', fetchMock)

    renderBanner('2026-10-02', DEVICE_NOW + 20 * 60_000) // skewed anchor → seq-1 fetch fires on mount
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    // bfcache restore while seq-1 is still in flight → seq-2 fetch fires.
    await act(async () => {
      const ev = new Event('pageshow') as PageTransitionEvent
      Object.defineProperty(ev, 'persisted', { value: true })
      window.dispatchEvent(ev)
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    // Second (later-started) request resolves FIRST, reporting no skew.
    resolveSecond(jsonResponse({ nowMs: DEVICE_NOW }))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())

    // First (earlier-started) request FINALLY resolves, reporting a big skew.
    // It must be discarded — it was superseded before it ever landed.
    resolveFirst(jsonResponse({ nowMs: DEVICE_NOW + 45 * 60_000 }))
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('(e) a rejected fetch never shows a banner', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    vi.stubGlobal('fetch', fetchMock)

    renderBanner('2026-10-02', DEVICE_NOW + 20 * 60_000)

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('(e) an HTML body (e.g. an auth redirect) that fails to parse as JSON never shows a banner', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    } as unknown as Response)
    vi.stubGlobal('fetch', fetchMock)

    renderBanner('2026-10-02', DEVICE_NOW + 20 * 60_000)

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('(f) Dismiss hides the banner, and it stays hidden across a remount (session flag)', async () => {
    const tenMin = 10 * 60_000
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ nowMs: DEVICE_NOW + tenMin }))
    vi.stubGlobal('fetch', fetchMock)

    const { unmount } = renderBanner('2026-10-02', DEVICE_NOW + tenMin)
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())

    const dismissBtn = screen.getByRole('button', { name: /dismiss/i })
    await act(async () => { dismissBtn.click() })
    expect(screen.queryByRole('status')).toBeNull()
    expect(window.sessionStorage.getItem('ew:clock-skew-dismissed')).toBe('1')

    unmount()
    cleanup()

    renderBanner('2026-10-02', DEVICE_NOW + tenMin)
    // Re-confirms skew is still real, but the dismissal flag must suppress it.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByRole('status')).toBeNull()
  })
})
