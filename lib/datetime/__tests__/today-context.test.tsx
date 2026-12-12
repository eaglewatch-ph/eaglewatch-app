// lib/datetime/__tests__/today-context.test.tsx
//
// <TodayProvider> renders the server's `today` first (hydration-safe), then
// advances the SERVER clock by device-elapsed time so a tab left open
// overnight rolls over at PHT midnight — even when the device clock is days off.

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, render, screen, cleanup, waitFor } from '@testing-library/react'
import { TodayProvider, useToday, useServerClockOffsetMs } from '../today-context'
import { CLOCK_OFFSET_REFRESH_MS, CLOCK_OFFSET_STORAGE_KEY, persistClockOffset } from '../clock-offset-storage'

// Sentry stand-in for the clock-skew tags: onSentryReady runs the callback at once, setTag records every call.
const sentryTags = vi.hoisted(() => ({ setTag: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({
  onSentryReady: (cb: (s: { setTag: (k: string, v: string) => void }) => void) => cb(sentryTags),
}))

function Show() {
  return <span data-testid="today">{useToday()}</span>
}

afterEach(() => vi.useRealTimers())

describe('<TodayProvider>', () => {
  it('first render is exactly the server today, whatever the device clock says', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z'))
    render(
      <TodayProvider today="2026-09-30" nowMs={Date.parse('2026-09-30T15:50:00Z')}>
        <Show />
      </TodayProvider>,
    )
    expect(screen.getByTestId('today').textContent).toBe('2026-09-30')
  })

  it('rolls over at PHT midnight using server time + device-elapsed time, not the device date', async () => {
    vi.useFakeTimers()
    // Device clock is 3 days fast. Server says 23:50 PHT on 2026-09-30
    // (15:50Z). Ten minutes of device time later it is 00:00 PHT on 10-01.
    vi.setSystemTime(new Date('2026-10-03T15:50:00Z'))
    render(
      <TodayProvider today="2026-09-30" nowMs={Date.parse('2026-09-30T15:50:00Z')}>
        <Show />
      </TodayProvider>,
    )
    expect(screen.getByTestId('today').textContent).toBe('2026-09-30')
    await act(async () => { vi.advanceTimersByTime(5 * 60_000) })
    expect(screen.getByTestId('today').textContent).toBe('2026-09-30')
    await act(async () => { vi.advanceTimersByTime(6 * 60_000) })
    // A device-date read would say 2026-10-04; the server-anchored day is 10-01.
    expect(screen.getByTestId('today').textContent).toBe('2026-10-01')
  })
})

// useServerClockOffsetMs() — the clock-skew banner's raw offset reader.
// useConfirmedClockSkewMs() (the banner's actual gate) is covered end-to-end
// in components/__tests__/ClockSkewBanner.test.tsx, where the fetch/pageshow
// mechanics live.
describe('useServerClockOffsetMs()', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in this test')))
  })

  it('is null outside a <TodayProvider> — it must NOT throw (unlike useToday())', () => {
    function Read() {
      const offset = useServerClockOffsetMs()
      return <span data-testid="offset">{offset === null ? 'null' : String(offset)}</span>
    }
    expect(() => render(<Read />)).not.toThrow()
    expect(screen.getByTestId('offset').textContent).toBe('null')

    function ReadToday() {
      useToday()
      return null
    }
    expect(() => render(<ReadToday />)).toThrow(/useToday\(\) called outside/)
  })

  it('is null before mount, then the server-minus-device anchor after mount', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-30T15:50:00Z')) // device = server here, offset ~0
    function Read() {
      const offset = useServerClockOffsetMs()
      return <span data-testid="offset">{offset === null ? 'null' : String(offset)}</span>
    }
    render(
      <TodayProvider today="2026-09-30" nowMs={Date.parse('2026-09-30T15:50:00Z')}>
        <Read />
      </TodayProvider>,
    )
    // React commits the effect synchronously under `render` from
    // @testing-library/react (wrapped in act internally), so by the time
    // render() returns the mount effect has already set the anchor.
    expect(screen.getByTestId('offset').textContent).toBe('0')
  })
})

// Issue #2204: the clock_skew tag must not report a stale RSC anchor (page age) as a skew bucket, and an unconfirmed
// skewed reading is retried on `online` / tab-visible. Device clock is a Date.now spy (real timers, see
// components/__tests__/ClockSkewBanner.test.tsx for why).
describe('clock_skew tags and re-confirmation', () => {
  const MIN = 60_000
  const T0 = Date.parse('2026-10-02T12:00:00Z')
  let deviceNow = T0
  // performance.now() spy: the monotonic clock never follows a wall-clock correction, so tests move it with real time only.
  let monoNow = 1_000
  let serverMinusDevice = 10 * MIN // what /api/time will report
  const fetchMock = vi.fn()
  const tags = () => Object.fromEntries(sentryTags.setTag.mock.calls as [string, string][])
  const ok = () => ({ ok: true, json: () => Promise.resolve({ nowMs: deviceNow + serverMinusDevice }) }) as Response
  const view = (anchor: number) => (
    <TodayProvider today="2026-10-02" nowMs={T0 + anchor}>
      <Show />
    </TodayProvider>
  )
  const setVisibility = (v: 'visible' | 'hidden') =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
  // Real time passing: both clocks advance together.
  const elapse = (ms: number) => { deviceNow += ms; monoNow += ms }
  const fire = (target: Window | Document, type: string) => act(async () => { target.dispatchEvent(new Event(type)) })

  beforeEach(() => {
    window.localStorage.clear() // an earlier confirm persists an offset; it must not leak into the next test
    deviceNow = T0
    monoNow = 1_000
    serverMinusDevice = 10 * MIN
    vi.spyOn(Date, 'now').mockImplementation(() => deviceNow)
    vi.spyOn(performance, 'now').mockImplementation(() => monoNow)
    fetchMock.mockReset()
    sentryTags.setTag.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    setVisibility('visible')
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    window.localStorage.clear()
    delete (document as unknown as { visibilityState?: unknown }).visibilityState
  })

  it('unconfirmed + warn: clock_skew is "unconfirmed" and the raw anchor bucket is in clock_skew_anchor', async () => {
    fetchMock.mockRejectedValue(new Error('no signal'))
    render(view(3 * 60 * MIN)) // a stale cached page: anchor reads 3 h
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(tags()).toMatchObject({ clock_skew: 'unconfirmed', clock_skew_anchor: '>1h', clock_skew_confirmed: 'no' })
  })

  // R4-B1: a device with no measurement (or one older than 24 h) confirms once; these two seed a fresh one to isolate the rest.
  it('unconfirmed + ok keeps the bucket and never fetches (fresh stored measurement)', () => {
    persistClockOffset(0, deviceNow - MIN)
    render(view(30_000))
    expect(tags()).toMatchObject({ clock_skew: '<1m', clock_skew_confirmed: 'no' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a later confirm upgrades the tags to the confirmed bucket and clears the anchor tag', async () => {
    fetchMock.mockRejectedValueOnce(new Error('no signal')).mockImplementation(() => Promise.resolve(ok()))
    serverMinusDevice = 2 * MIN
    render(view(3 * 60 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(tags().clock_skew).toBe('unconfirmed')
    await fire(window, 'online')
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '1-5m', clock_skew_anchor: 'n/a', clock_skew_confirmed: 'yes' }))
  })

  it('"online" re-confirms an unconfirmed skewed reading', async () => {
    fetchMock.mockRejectedValueOnce(new Error('no signal')).mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await fire(window, 'online')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('"visibilitychange" re-confirms only when the tab became visible', async () => {
    fetchMock.mockRejectedValueOnce(new Error('no signal')).mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    setVisibility('hidden')
    await fire(document, 'visibilitychange')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    await fire(document, 'visibilitychange')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('does nothing on online / visible when the clock reads fine and the stored measurement is fresh', async () => {
    persistClockOffset(0, deviceNow - MIN)
    render(view(30_000))
    await fire(window, 'online')
    await fire(document, 'visibilitychange')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not re-confirm inside the cooldown, does once it has passed while still skewed', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await waitFor(() => expect(tags().clock_skew_confirmed).toBe('yes'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    elapse(4 * MIN)
    await fire(window, 'online')
    await fire(document, 'visibilitychange')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    elapse(2 * MIN) // 6 min since the confirm
    await fire(window, 'online')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  // R1-F1: the cooldown is stamped with the DEVICE clock. A guard who corrects an AHEAD clock moves it backwards, so
  // elapsed goes negative: that must count as stale, not as "confirmed a moment ago" for the next ~2 h.
  it('re-confirms when the device clock moved BACKWARDS after a confirm (an ahead clock was corrected)', async () => {
    serverMinusDevice = -2 * 60 * MIN // clock reads 2 h ahead
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    render(view(-2 * 60 * MIN))
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '>1h', clock_skew_confirmed: 'yes' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    deviceNow -= 2 * 60 * MIN // the guard fixes the clock in Settings and returns to the tab (monotonic clock untouched)
    serverMinusDevice = 5 * MIN // still off by a little, so the reading stays 'warn'
    await fire(document, 'visibilitychange')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '5-60m', clock_skew_confirmed: 'yes' }))
  })

  it('a re-render after the device clock moved backwards re-confirms instead of trusting the cooldown (mount path)', async () => {
    serverMinusDevice = -2 * 60 * MIN
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    const { rerender } = render(view(-2 * 60 * MIN))
    await waitFor(() => expect(tags().clock_skew_confirmed).toBe('yes'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    deviceNow -= 2 * 60 * MIN
    // router.refresh(): a fresh server pair; the corrected device clock now reads the 10 min the server says
    rerender(<TodayProvider today="2026-10-02" nowMs={deviceNow + 10 * MIN}><Show /></TodayProvider>)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  // R2-F3: a correction SMALLER than the real time since the confirm leaves a small positive wall-clock elapsed time.
  it('re-confirms when a 7 min ahead clock is corrected 8 min after the confirm (positive but inconsistent elapsed time)', async () => {
    serverMinusDevice = -7 * MIN
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    render(view(-7 * MIN))
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '5-60m', clock_skew_confirmed: 'yes' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    elapse(8 * MIN)
    deviceNow -= 7 * MIN // wall clock reads 1 min since the confirm; the monotonic clock says 8
    serverMinusDevice = 5 * MIN
    await fire(document, 'visibilitychange')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '5-60m', clock_skew_confirmed: 'yes' }))
  })

  it('the same inconsistent elapsed time makes a re-render re-confirm instead of trusting the cooldown (mount path)', async () => {
    serverMinusDevice = -7 * MIN
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    const { rerender } = render(view(-7 * MIN))
    await waitFor(() => expect(tags().clock_skew_confirmed).toBe('yes'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    elapse(8 * MIN)
    deviceNow -= 7 * MIN
    rerender(<TodayProvider today="2026-10-02" nowMs={deviceNow + 10 * MIN}><Show /></TodayProvider>)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('a wall clock that agrees with the monotonic clock keeps the cooldown (a few seconds of drift is not a jump)', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await waitFor(() => expect(tags().clock_skew_confirmed).toBe('yes'))
    deviceNow += 4 * MIN + 5_000
    monoNow += 4 * MIN
    await fire(window, 'online')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // R2-F2: a confirmed 'ok' value must not hide a newer skewed anchor whose own confirm failed.
  it('"online" retries a newer skewed anchor whose confirm failed, even when an older confirm said the clock was fine', async () => {
    serverMinusDevice = 10_000
    fetchMock.mockImplementationOnce(() => Promise.resolve(ok()))
    const { rerender } = render(view(10 * MIN))
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '<1m', clock_skew_confirmed: 'yes' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    elapse(6 * MIN) // past the cooldown
    fetchMock.mockRejectedValue(new Error('no signal'))
    rerender(<TodayProvider today="2026-10-02" nowMs={deviceNow + 10 * MIN}><Show /></TodayProvider>)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => {})
    await fire(window, 'online')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  })

  // R1-F2: /api/time has a timeout and an RTT bound, so a hung or very slow request degrades to "unconfirmed".
  it('aborts a hung /api/time request after 10 s, frees the in-flight guard and lets the next event retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) // Date.now stays the spy
    let signal: AbortSignal | undefined
    fetchMock.mockImplementationOnce((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
      signal = init.signal as AbortSignal
      signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
    })).mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await act(async () => {})
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(signal).toBeDefined()
    await fire(window, 'online') // still in flight: dropped
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(signal!.aborted).toBe(false)
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(signal!.aborted).toBe(true)
    expect(tags()).toMatchObject({ clock_skew: 'unconfirmed', clock_skew_confirmed: 'no' })
    await fire(window, 'online') // the guard is free again
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not confirm a reply that took longer than 10 s (RTT midpoint would be wrong); the next event retries', async () => {
    fetchMock.mockImplementationOnce(() => new Promise<Response>((res) => {
      elapse(12 * MIN) // the response is handled 12 min after t0 (phone slept with the request open)
      res(ok())
    })).mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(tags()).toMatchObject({ clock_skew: 'unconfirmed', clock_skew_confirmed: 'no' })
    await fire(window, 'online')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(tags().clock_skew_confirmed).toBe('yes'))
  })

  it('does not re-confirm a confirmed reading that turned out fine', async () => {
    serverMinusDevice = 10_000 // the anchor lied (stale page); the device clock is fine
    fetchMock.mockImplementation(() => Promise.resolve(ok()))
    render(view(10 * MIN))
    await waitFor(() => expect(tags()).toMatchObject({ clock_skew: '<1m', clock_skew_confirmed: 'yes' }))
    elapse(10 * MIN)
    await fire(window, 'online')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not stack a second request while one is in flight', async () => {
    let release!: (r: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((r) => { release = r }))
    render(view(10 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await fire(window, 'online')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { release(ok()) })
    await waitFor(() => expect(tags().clock_skew_confirmed).toBe('yes'))
  })

  it('removes both listeners on unmount, and a late event then does nothing', async () => {
    fetchMock.mockRejectedValue(new Error('no signal'))
    const winAdd = vi.spyOn(window, 'addEventListener')
    const winRemove = vi.spyOn(window, 'removeEventListener')
    const docAdd = vi.spyOn(document, 'addEventListener')
    const docRemove = vi.spyOn(document, 'removeEventListener')
    const { unmount } = render(view(10 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const handlerOf = (spy: { mock: { calls: unknown[][] } }, type: string) => spy.mock.calls.find((c) => c[0] === type)?.[1]
    const onlineHandler = handlerOf(winAdd, 'online')
    const visHandler = handlerOf(docAdd, 'visibilitychange')
    expect(onlineHandler).toBeTypeOf('function')
    expect(visHandler).toBeTypeOf('function')
    unmount()
    expect(winRemove).toHaveBeenCalledWith('online', onlineHandler)
    expect(docRemove).toHaveBeenCalledWith('visibilitychange', visHandler)
    await fire(window, 'online')
    await fire(document, 'visibilitychange')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

// The confirmed offset is kept on the device so an OFFLINE form open can still tell the day (useShellFreshToday).
describe('persisting the confirmed offset', () => {
  const MIN = 60_000
  const T0 = Date.parse('2026-10-02T12:00:00Z')
  const fetchMock = vi.fn()
  const stored = () => window.localStorage.getItem(CLOCK_OFFSET_STORAGE_KEY)
  const view = (anchor: number) => (
    <TodayProvider today="2026-10-02" nowMs={T0 + anchor}>
      <Show />
    </TodayProvider>
  )

  beforeEach(() => {
    window.localStorage.clear()
    vi.spyOn(Date, 'now').mockImplementation(() => T0)
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  const SEEDED_STALE = T0 - CLOCK_OFFSET_REFRESH_MS - MIN // a measurement just past its 24 h
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })

  it('a successful confirm stores the offset and when it was confirmed', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 + 10 * MIN }) } as Response)
    render(view(3 * 60 * MIN))
    await waitFor(() => expect(stored()).not.toBeNull())
    expect(JSON.parse(stored() as string)).toEqual({ offsetMs: 10 * MIN, confirmedAt: T0 })
  })

  it('a failed confirm stores nothing', async () => {
    fetchMock.mockRejectedValue(new Error('no signal'))
    render(view(3 * 60 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
    expect(stored()).toBeNull()
  })

  it('a non-OK answer stores nothing', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) } as Response)
    render(view(3 * 60 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
    expect(stored()).toBeNull()
  })
  it('an anchor that reads fine does NOT delete a stored offset: a due measurement asks the server, and an offline answer keeps it', async () => {
    // A cached offline shell carries a stale nowMs, so a behind clock can read fine by coincidence.
    const before = JSON.stringify({ offsetMs: 3 * 24 * 60 * MIN, confirmedAt: SEEDED_STALE })
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, before)
    fetchMock.mockRejectedValue(new Error('no signal'))
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
    expect(stored()).toBe(before)
  })

  // R4-B1 (replaces the round-3 "warn-only" rule): every successful confirm stores its offset, whatever its size.
  it('a confirm that says the clock is fine overwrites an older stored offset with the new (~0) measurement', async () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs: 3 * 24 * 60 * MIN, confirmedAt: SEEDED_STALE }))
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(JSON.parse(stored() as string)).toEqual({ offsetMs: 0, confirmedAt: T0 }))
  })

  it('a small confirmed offset (4 min) is stored, not discarded', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 - 4 * MIN }) } as Response)
    render(view(0))
    await waitFor(() => expect(JSON.parse(stored() as string)).toEqual({ offsetMs: -4 * MIN, confirmedAt: T0 }))
  })

  it('a fine confirm on a skewed-looking anchor stores that small offset too', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 + MIN }) } as Response)
    render(view(3 * 60 * MIN))
    await waitFor(() => expect(JSON.parse(stored() as string)).toEqual({ offsetMs: MIN, confirmedAt: T0 }))
  })

  it('a fine clock with a fresh stored measurement makes no round trip on the next load', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    const first = render(view(0)) // nothing stored: one confirm
    await waitFor(() => expect(stored()).not.toBeNull())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    first.unmount()
    fetchMock.mockClear()
    render(view(0))
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('nothing stored: a fine clock confirms once', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(stored()).not.toBeNull())
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a stored measurement older than 24 h triggers one confirm', async () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs: 0, confirmedAt: SEEDED_STALE }))
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(JSON.parse(stored() as string).confirmedAt).toBe(T0))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a stored measurement just under 24 h old is still fresh: no round trip', async () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs: 0, confirmedAt: T0 - CLOCK_OFFSET_REFRESH_MS + MIN }))
    render(view(0))
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a failed due confirm is retried on "online" while still due; once it lands nothing more is paid', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('no signal'))
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await settle()
    expect(stored()).toBeNull()
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(stored()).not.toBeNull())
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a failed due confirm is retried when the tab becomes visible again', async () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs: 3 * 24 * 60 * MIN, confirmedAt: SEEDED_STALE }))
    fetchMock
      .mockRejectedValueOnce(new Error('no signal'))
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await settle()
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(JSON.parse(stored() as string)).toEqual({ offsetMs: 0, confirmedAt: T0 }))
  })

  // R4-B1 follow-up: a fresh stored 'warn'-size offset that CONTRADICTS a fine-reading anchor (the phone clock was corrected
  // the same day) is settled by one confirm, without waiting for the 24 h refresh.
  it('corrected clock the same day: a fresh stored +3 d with a fine anchor makes exactly one confirm, which overwrites it', async () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs: 3 * 24 * 60 * MIN, confirmedAt: T0 - MIN }))
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(JSON.parse(stored() as string)).toEqual({ offsetMs: 0, confirmedAt: T0 }))
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('corrected clock the same day, offline: the contradiction is retried on "online" and the answer overwrites the stored offset', async () => {
    const before = JSON.stringify({ offsetMs: 3 * 24 * 60 * MIN, confirmedAt: T0 - MIN })
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, before)
    fetchMock
      .mockRejectedValueOnce(new Error('no signal'))
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: T0 }) } as Response)
    render(view(0))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await settle()
    expect(stored()).toBe(before)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(JSON.parse(stored() as string)).toEqual({ offsetMs: 0, confirmedAt: T0 }))
  })

  it('a fresh stored small offset (-4 min) with a fine anchor is no contradiction: no round trip', async () => {
    persistClockOffset(-4 * MIN, T0 - MIN)
    render(view(0))
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('no event pays a round trip while a fresh measurement is stored', async () => {
    persistClockOffset(-4 * MIN, T0 - MIN)
    render(view(0))
    await settle()
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a skewed reading leaves the stored offset alone until a confirm replaces it', async () => {
    const before = JSON.stringify({ offsetMs: 5 * MIN, confirmedAt: T0 - MIN })
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, before)
    fetchMock.mockRejectedValue(new Error('no signal'))
    render(view(3 * 60 * MIN))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
    expect(stored()).toBe(before)
  })
})

// Issue #2283: with storage blocked (private mode / quota) nothing is ever stored, so "no stored measurement" would make a
// confirm due on every re-render / online / visible event. A confirm from THIS page life stands in for the stored one.
describe('storage blocked: one confirm per page life', () => {
  const MIN = 60_000
  const T0 = Date.parse('2026-10-02T12:00:00Z')
  let deviceNow = T0
  let monoNow = 1_000
  const fetchMock = vi.fn()
  const view = (today: string, anchor: number) => (
    <TodayProvider today={today} nowMs={deviceNow + anchor}>
      <Show />
    </TodayProvider>
  )
  const elapse = (ms: number) => { deviceNow += ms; monoNow += ms }
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
  const fireEvents = async () => {
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  }

  beforeEach(() => {
    deviceNow = T0
    monoNow = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => deviceNow)
    vi.spyOn(performance, 'now').mockImplementation(() => monoNow)
    // Blocked storage: reading the property throws (what lib/safe-storage degrades on).
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    fetchMock.mockReset()
    fetchMock.mockImplementation(async () => ({ ok: true, json: () => Promise.resolve({ nowMs: deviceNow }) }) as Response)
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete (document as unknown as { visibilityState?: unknown }).visibilityState
  })

  it('mounts with one confirm, then re-renders and online / visible events a long while later pay nothing more', async () => {
    const { rerender } = render(view('2026-10-02', 0))
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    for (let i = 1; i <= 3; i++) {
      elapse(10 * MIN) // well past the 5 min cooldown, both clocks agreeing
      rerender(view(`2026-10-0${2 + i}`, 500)) // a fresh (today, nowMs) pair, like router.refresh()
      await settle()
      await fireEvents()
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a wall-clock jump (the date was changed in Settings) makes a confirm due again', async () => {
    const { rerender } = render(view('2026-10-02', 0))
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    deviceNow += 30 * MIN // the wall clock moved, the monotonic clock did not
    rerender(view('2026-10-03', 0))
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
