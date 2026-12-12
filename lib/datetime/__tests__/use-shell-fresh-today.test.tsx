// lib/datetime/__tests__/use-shell-fresh-today.test.tsx
//
// useShellFreshToday(): the first render is exactly the server date; after mount a STALE shell (saved offline) moves forward
// to the device-corrected day, and only forward.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { TodayProvider } from '../today-context'
import { CLOCK_OFFSET_STORAGE_KEY, persistClockOffset } from '../clock-offset-storage'
import { shellFreshNote, shellFreshToday, useShellFreshToday } from '../use-shell-fresh-today'

vi.mock('@/lib/monitoring/sentry-lazy', () => ({ onSentryReady: () => {} }))

const HOUR = 3_600_000
const DAY = 24 * HOUR
// 2026-11-15 10:00 PHT = 02:00Z: when the shell was rendered.
const RENDERED = Date.parse('2026-11-15T02:00:00Z')
const SERVER_TODAY = '2026-11-15'

let deviceNow = RENDERED
const fetchMock = vi.fn()

function Show({ serverNowMs = RENDERED, serverToday = SERVER_TODAY }: { serverNowMs?: number | null; serverToday?: string }) {
  const { today, fromDeviceClock } = useShellFreshToday({ serverToday, serverNowMs })
  return <span data-testid="out">{`${today}|${fromDeviceClock}`}</span>
}
const out = () => screen.getByTestId('out').textContent

beforeEach(() => {
  deviceNow = RENDERED
  vi.spyOn(Date, 'now').mockImplementation(() => deviceNow)
  fetchMock.mockReset()
  fetchMock.mockRejectedValue(new Error('offline'))
  vi.stubGlobal('fetch', fetchMock)
  window.localStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('shellFreshToday (pure)', () => {
  const base = { serverToday: SERVER_TODAY, serverNowMs: RENDERED, offsetMs: 0 }
  it('keeps the server date inside the hour', () => {
    expect(shellFreshToday({ ...base, deviceNowMs: RENDERED + HOUR - 1 })).toEqual({ today: SERVER_TODAY, fromDeviceClock: false })
  })
  it('a shell two days old moves to the device day and says so', () => {
    expect(shellFreshToday({ ...base, deviceNowMs: RENDERED + 2 * DAY })).toEqual({ today: '2026-11-17', fromDeviceClock: true })
  })
  it('stale by hours but still the same PHT day: no change', () => {
    expect(shellFreshToday({ ...base, deviceNowMs: RENDERED + 3 * HOUR })).toEqual({ today: SERVER_TODAY, fromDeviceClock: false })
  })
  it('never moves earlier than the server date', () => {
    expect(shellFreshToday({ ...base, deviceNowMs: RENDERED - 2 * DAY })).toEqual({ today: SERVER_TODAY, fromDeviceClock: false })
  })
  it('applies the offset: a phone 3 days behind lands on the right day', () => {
    // Real time is the 17th; the phone says the 14th (3 days behind), offset +3 days.
    expect(shellFreshToday({ ...base, deviceNowMs: RENDERED + 2 * DAY - 3 * DAY, offsetMs: 3 * DAY })).toEqual({ today: '2026-11-17', fromDeviceClock: true })
  })
  it('an offset that lands beyond the Date range falls back to the server date (no RangeError)', () => {
    expect(shellFreshToday({ ...base, deviceNowMs: RENDERED + 2 * DAY, offsetMs: 1e300 })).toEqual({ today: SERVER_TODAY, fromDeviceClock: false })
  })
  it('a non-finite input falls back to the server date', () => {
    expect(shellFreshToday({ ...base, deviceNowMs: Number.NaN })).toEqual({ today: SERVER_TODAY, fromDeviceClock: false })
  })
})

describe('useShellFreshToday()', () => {
  it('renders the server date on the first render, whatever the device says', () => {
    deviceNow = RENDERED + 2 * DAY
    const seen: string[] = []
    function Probe() {
      const { today } = useShellFreshToday({ serverToday: SERVER_TODAY, serverNowMs: RENDERED })
      seen.push(today)
      return null
    }
    render(<Probe />)
    expect(seen[0]).toBe(SERVER_TODAY)
  })

  it('stale shell: the device date after mount, flagged', () => {
    deviceNow = RENDERED + 2 * DAY
    render(<Show />)
    expect(out()).toBe('2026-11-17|true')
  })

  it('fresh shell: the server date', () => {
    deviceNow = RENDERED + 10 * 60_000
    render(<Show />)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('device behind the server: no change', () => {
    deviceNow = RENDERED - 2 * DAY
    render(<Show />)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('serverNowMs null switches the correction off', () => {
    deviceNow = RENDERED + 2 * DAY
    render(<Show serverNowMs={null} />)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('applies the stored offset: a phone running 3 days behind still lands on the real day', () => {
    // Real time is the 17th 10:00 PHT; the phone clock says the 14th. The last confirm (a minute ago on the phone) said +3 days.
    deviceNow = RENDERED + 2 * DAY - 3 * DAY
    persistClockOffset(3 * DAY, deviceNow - 60_000)
    render(<Show />)
    expect(out()).toBe('2026-11-17|true')
  })

  it('without the stored offset the same phone shows the server date (behind: never earlier)', () => {
    deviceNow = RENDERED + 2 * DAY - 3 * DAY
    render(<Show />)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('ignores a stored offset older than 30 days', () => {
    deviceNow = RENDERED + 2 * DAY - 3 * DAY
    persistClockOffset(3 * DAY, deviceNow - 31 * DAY)
    render(<Show />)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('malformed stored value: offset 0, no crash', () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, '{nope')
    deviceNow = RENDERED + 2 * DAY
    render(<Show />)
    expect(out()).toBe('2026-11-17|true')
  })

  it('an absurd stored offset is ignored, never a throw (corrupted storage)', () => {
    window.localStorage.setItem(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs: 1e300, confirmedAt: RENDERED + 2 * DAY - 60_000 }))
    deviceNow = RENDERED + 2 * DAY
    expect(() => render(<Show />)).not.toThrow()
    expect(out()).toBe('2026-11-17|true')
  })

  it('storage that throws: offset 0, no crash', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    deviceNow = RENDERED + 2 * DAY
    expect(() => render(<Show />)).not.toThrow()
    expect(out()).toBe('2026-11-17|true')
  })

  it('a confirm arriving later reverts to the server date when the shell was not stale after all', async () => {
    // The phone clock is 3 days ahead (it says the 18th) while the shell is fresh: the unconfirmed first read looks stale.
    deviceNow = RENDERED + 3 * DAY
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: RENDERED }) } as Response)
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <Show />
      </TodayProvider>,
    )
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('a stored offset older than 24 h is re-measured on a fresh online page whose own clock reads fine, and the fine answer wins', async () => {
    // The phone was 3 days BEHIND at the last confirm (over a day ago), then its clock was fixed; the page is fresh and the live anchor is ~0.
    // Changed by R4-B1: a stored offset younger than 24 h is now trusted over an unconfirmed anchor; an older one is due for a confirm.
    persistClockOffset(3 * DAY, deviceNow - DAY - 60_000)
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: RENDERED }) } as Response)
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <Show />
      </TodayProvider>,
    )
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('R4-B1: a stored small offset (-4 min) still beats an unconfirmed fine-looking anchor (no provider confirm yet)', () => {
    // Real 23:58 PHT on the 15th, the phone reads 00:02 on the 16th; the offline stale shell agrees with it (anchor ~0).
    deviceNow = Date.parse('2026-11-15T16:02:00Z')
    persistClockOffset(-4 * 60_000, deviceNow - 60_000)
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={deviceNow}>
        <Show serverNowMs={RENDERED} />
      </TodayProvider>,
    )
    expect(out()).toBe(`${SERVER_TODAY}|false`) // the phone's 16th is not today yet
  })

  it('R4-B1 follow-up: a fresh stored +3 d offset that contradicts a fine anchor (clock corrected the same day) is not applied; one confirm settles it', async () => {
    // The phone was 3 days behind at the last confirm (a minute ago), then its clock was fixed; the page is fresh, anchor ~0.
    persistClockOffset(3 * DAY, deviceNow - 60_000)
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: RENDERED }) } as Response)
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <Show />
      </TodayProvider>,
    )
    expect(out()).toBe(`${SERVER_TODAY}|false`) // before the confirm lands
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(out()).toBe(`${SERVER_TODAY}|false`)
  })

  it('R4-B1 follow-up: same contradiction on a stale offline shell: the fine anchor decides, the phone own day', async () => {
    // Shell rendered at RENDERED; now real time is 2 days later (the 17th). The phone was fixed today; it agrees with real time.
    deviceNow = RENDERED + 2 * DAY
    persistClockOffset(3 * DAY, deviceNow - 60_000) // an old +3 d measurement from before the fix
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={deviceNow}>
        <Show serverNowMs={RENDERED} />
      </TodayProvider>,
    )
    // Anchor says the clock is fine (0): the stale shell moves to the phone's own (correct) day, not 3 days beyond it.
    expect(out()).toBe('2026-11-17|true')
  })

  it('R4-B1: a phone 4 min ahead, confirmed earlier, still lands on the right day offline near PHT midnight', async () => {
    // Earlier on the 15th (real 19:00 PHT = 11:00Z) the fine-looking clock (4 min ahead) is confirmed online: -4 min is stored.
    const real1 = Date.parse('2026-11-15T11:00:00Z')
    deviceNow = real1 + 4 * 60_000
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: real1 }) } as Response)
    const first = render(
      <TodayProvider today={SERVER_TODAY} nowMs={real1}>
        <Show serverNowMs={real1} />
      </TodayProvider>,
    )
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    first.unmount()
    // Real 23:58 PHT (15:58Z): the phone reads 00:02 on the 16th. Offline, the shell is the one rendered at RENDERED.
    deviceNow = Date.parse('2026-11-15T16:02:00Z')
    fetchMock.mockReset()
    fetchMock.mockRejectedValue(new Error('offline'))
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <Show />
      </TodayProvider>,
    )
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    expect(out()).toBe(`${SERVER_TODAY}|false`) // the phone's 16th is not today yet
  })

  it('offline on a stale shell inside the provider: the stored offset decides, the failed confirm changes nothing', async () => {
    deviceNow = RENDERED + 2 * DAY
    persistClockOffset(0, deviceNow - 60_000)
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <Show />
      </TodayProvider>,
    )
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalled()
    expect(out()).toBe('2026-11-17|true')
  })
})

// Issues #2273 / #2275: the form tells the supervisor WHICH clock set the date (basis) and when the phone clock changed
// since its last online check (clockChanged: the date is then not moved by the stored offset).
describe('useShellFreshToday(): basis and clockChanged', () => {
  const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
  function ShowFull({ serverNowMs = RENDERED, serverToday = SERVER_TODAY }: { serverNowMs?: number | null; serverToday?: string }) {
    const { today, fromDeviceClock, basis, clockChanged } = useShellFreshToday({ serverToday, serverNowMs })
    return <span data-testid="full">{`${today}|${fromDeviceClock}|${basis}|${clockChanged}`}</span>
  }
  const full = () => screen.getByTestId('full').textContent

  it("basis 'stored': the date moved on a stored offset of warn size with no live confirm", () => {
    // Real time is the 17th; the phone says the 14th. The last confirm (a minute ago on the phone) said +3 days.
    deviceNow = RENDERED + 2 * DAY - 3 * DAY
    persistClockOffset(3 * DAY, deviceNow - 60_000)
    render(<ShowFull />)
    expect(full()).toBe('2026-11-17|true|stored|false')
  })

  it("basis 'phone': the date moved on a live confirm", async () => {
    deviceNow = RENDERED + 2 * DAY // a stale shell on a phone whose clock is right
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ nowMs: deviceNow }) } as Response)
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <ShowFull />
      </TodayProvider>,
    )
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(full()).toBe('2026-11-17|true|phone|false')
  })

  it("basis 'phone': offset 0 (nothing stored, no provider) and a small stored offset", () => {
    deviceNow = RENDERED + 2 * DAY
    const first = render(<ShowFull />)
    expect(full()).toBe('2026-11-17|true|phone|false')
    first.unmount()
    persistClockOffset(-4 * 60_000, deviceNow - 60_000)
    render(<ShowFull />)
    expect(full()).toBe('2026-11-17|true|phone|false')
  })

  it('clockChanged: a fresh stored warn offset contradicted by a fine anchor leaves the date alone and flags it until a confirm lands', async () => {
    persistClockOffset(3 * DAY, deviceNow - 60_000) // the phone was 3 days behind a minute ago, then its clock was fixed
    let release: (r: Response) => void = () => {}
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { release = resolve }))
    render(
      <TodayProvider today={SERVER_TODAY} nowMs={RENDERED}>
        <ShowFull />
      </TodayProvider>,
    )
    expect(full()).toBe(`${SERVER_TODAY}|false|null|true`)
    await act(async () => { release({ ok: true, json: () => Promise.resolve({ nowMs: RENDERED }) } as Response) })
    await settle()
    expect(full()).toBe(`${SERVER_TODAY}|false|null|false`)
  })

  it('a fresh shell sets nothing', () => {
    deviceNow = RENDERED + 10 * 60_000
    render(<ShowFull />)
    expect(full()).toBe(`${SERVER_TODAY}|false|null|false`)
  })

  it('basis and clockChanged do not leak into a render for a new serverToday', () => {
    deviceNow = RENDERED + 2 * DAY
    const seen: { serverToday: string; basis: unknown; clockChanged: unknown; fromDeviceClock: boolean; today: string }[] = []
    function Probe({ serverToday, serverNowMs }: { serverToday: string; serverNowMs: number }) {
      const r = useShellFreshToday({ serverToday, serverNowMs })
      seen.push({ serverToday, basis: r.basis, clockChanged: r.clockChanged, fromDeviceClock: r.fromDeviceClock, today: r.today })
      return null
    }
    const { rerender } = render(<Probe serverToday={SERVER_TODAY} serverNowMs={RENDERED} />)
    expect(seen[seen.length - 1]).toMatchObject({ basis: 'phone', fromDeviceClock: true })
    // A router.refresh() hands a newer shell that is fresh: its first render is the server value, with nothing flagged.
    rerender(<Probe serverToday="2026-11-17" serverNowMs={deviceNow} />)
    const first = seen.find((s) => s.serverToday === '2026-11-17')
    expect(first).toMatchObject({ today: '2026-11-17', fromDeviceClock: false, basis: null, clockChanged: false })
  })
})

describe('shellFreshNote()', () => {
  it('words the note by which clock set the date, and says nothing when nothing is flagged', () => {
    expect(shellFreshNote({ basis: 'phone', clockChanged: false })).toBe("Date set from this phone's clock (this page was saved offline). Check it.")
    expect(shellFreshNote({ basis: 'stored', clockChanged: false })).toBe("Date set from this phone's last time check online (its clock was off then). Check it.")
    expect(shellFreshNote({ basis: null, clockChanged: true })).toBe("This phone's clock changed since it last checked the time online. Check the date.")
    expect(shellFreshNote({ basis: 'phone', clockChanged: true })).toContain('clock changed') // a changed clock outranks the basis
    expect(shellFreshNote({ basis: null, clockChanged: false })).toBeNull()
  })
})
