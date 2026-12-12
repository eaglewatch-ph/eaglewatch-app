// "Use sound-off times" prefill + ?guard= arrival focus on the supervisor DAR cards.
// The button only FILLS the card — the assertion that matters is that what it
// fills is what the normal debounced save then sends.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { RosterRow } from '@/lib/dar/build-roster'
import type { DarSoundoffHint } from '@/lib/dar/soundoff-hint'

const saveDarEntry = vi.hoisted(() => vi.fn())
const submitDarForDate = vi.hoisted(() => vi.fn())

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))   // stable: DARMobileCards keeps it in a callback's deps
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/dar/save-entry', () => ({ saveDarEntry }))
vi.mock('@/lib/dar/submit-actions', () => ({ submitDarForDate }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

import { DARMobileCards } from '@/components/dar/DARMobileCards'

const WORK_DATE = '2026-10-08'
const GUARDS = [{ id: 'g-1', full_name: 'Arnel Halimbawa', guard_code: 'EW-001' }]
const IN = '2026-10-08T08:02:00+08:00'
const OUT = '2026-10-08T20:05:00+08:00'
const HINT: DarSoundoffHint = { startAt: IN, endAt: OUT, hours: 12, isDayOff: false }

function rosterRow(over: Partial<RosterRow> = {}): RosterRow {
  return {
    post_id: 'p-1', post_code: 'P1', post_name: 'Main Lobby', shift: 'DS', command_role: null,
    guard_id: 'g-1', status_code: 'present', time_in: null, time_out: null,
    draft_or_submitted: 'draft', unmanned_reason: null, photo_urls: [], post_type: 'permanent',
    is_historical: false, mismatchKind: null, area_id: null, area_name: null, area_sort: null,
    area_color: null, is_area_lead: false, lead_kind: null, area_lead_post_id: null,
    sched_time_in: null, sched_time_out: null, time_prefilled: false, ...over,
  }
}

function renderCards(
  extra: Partial<React.ComponentProps<typeof DARMobileCards>> = {},
  roster: RosterRow[] = [rosterRow()],
) {
  return render(
    <DARMobileCards
      detachmentId="det-1"
      workDate={WORK_DATE}
      roster={roster}
      guards={GUARDS}
      detachmentGuards={GUARDS}
      leadEmployeeId={null}
      deadlineMinutes={null}
      dutyWindows={null}
      initialSubmittedAt={null}
      periodClosed={false}
      initialNotes={{}}
      nowMs={Date.parse('2026-10-08T04:00:00Z')}
      {...extra}
    />,
  )
}

const BUTTON = /Use sound-off times \(08:02–20:05\)/

describe('<DARMobileCards> sound-off hint', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    saveDarEntry.mockReset()
    saveDarEntry.mockResolvedValue({ ok: true, updatedAt: 'x', isLate: false })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('offers the button on an expanded card; clicking fills the inputs and the debounced save sends the hint instants', async () => {
    renderCards({ soundoffByGuard: { 'g-1': HINT } })
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull() // collapsed
    fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
    fireEvent.click(screen.getByRole('button', { name: BUTTON }))

    const inputs = document.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')
    expect(inputs[0].value).toBe('2026-10-08T08:02')
    expect(inputs[1].value).toBe('2026-10-08T20:05')
    // Applied → nothing left to offer.
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull()

    await act(async () => { vi.advanceTimersByTime(3000) })
    await act(async () => { await Promise.resolve() })
    expect(saveDarEntry).toHaveBeenCalledTimes(1)
    expect(saveDarEntry.mock.calls[0][0]).toMatchObject({
      postId: 'p-1', shift: 'DS', guardId: 'g-1', statusCode: 'present', timeIn: IN, timeOut: OUT,
    })
  })

  it('offers nothing when the card already matches, or the guard has no hint', () => {
    renderCards(
      { soundoffByGuard: { 'g-1': HINT } },
      [rosterRow({ time_in: IN, time_out: OUT })],
    )
    fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
    expect(screen.queryByRole('button', { name: /Use sound-off times/ })).toBeNull()
  })

  it('offers nothing when the payroll period is closed', () => {
    renderCards({ soundoffByGuard: { 'g-1': HINT }, periodClosed: true })
    fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
    expect(screen.queryByRole('button', { name: /Use sound-off times/ })).toBeNull()
  })

  it('a day-off hint labels the button "Day off" and sets the status', async () => {
    renderCards({ soundoffByGuard: { 'g-1': { startAt: null, endAt: null, hours: null, isDayOff: true } } })
    fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
    fireEvent.click(screen.getByRole('button', { name: /Use sound-off times \(Day off\)/ }))
    await act(async () => { vi.advanceTimersByTime(3000) })
    await act(async () => { await Promise.resolve() })
    expect(saveDarEntry.mock.calls[0][0]).toMatchObject({ statusCode: 'day_off', timeIn: null, timeOut: null })
  })
})

describe('<DARMobileCards> ?guard= focus', () => {
  let scrollIntoView: ReturnType<typeof vi.fn>
  beforeEach(() => {
    vi.useFakeTimers()
    saveDarEntry.mockReset()
    scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView as unknown as Element['scrollIntoView']
  })
  afterEach(() => {
    vi.useRealTimers()
    // @ts-expect-error — restore jsdom's lack of scrollIntoView
    delete Element.prototype.scrollIntoView
  })

  it('expands the guard\'s card, rings it, scrolls to it, then drops the ring after 4s', async () => {
    renderCards(
      { focusGuardId: 'g-1', soundoffByGuard: { 'g-1': HINT } },
      [rosterRow(), rosterRow({ post_id: 'p-2', post_code: 'P2', post_name: 'Back Gate', guard_id: null })],
    )
    const focused = document.querySelector('[data-focused="true"]')
    expect(focused).not.toBeNull()
    expect(focused?.id).toBe('dar-card-p-1-DS')
    // Expanded without a click: the sound-off button is already visible.
    expect(screen.getByRole('button', { name: BUTTON })).toBeTruthy()
    // The other card is neither focused nor expanded.
    expect(document.querySelectorAll('[data-focused="true"]')).toHaveLength(1)

    await act(async () => { vi.advanceTimersByTime(100) }) // rAF
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' })

    await act(async () => { vi.advanceTimersByTime(4000) })
    expect(document.querySelector('[data-focused="true"]')).toBeNull()
    // Still expanded afterwards.
    expect(screen.getByRole('button', { name: BUTTON })).toBeTruthy()
  })

  it('focuses the post card when the guard is on a both-shifts post (NS side)', async () => {
    renderCards(
      { focusGuardId: 'g-1' },
      [rosterRow({ guard_id: null }), rosterRow({ shift: 'NS', guard_id: 'g-1' })],
    )
    const focused = document.querySelector('[data-focused="true"]')
    expect(focused?.id).toBe('dar-card-p-1-DS')
    await act(async () => { vi.advanceTimersByTime(100) })
    expect(scrollIntoView).toHaveBeenCalled()
    // The post is open: both shift sections are on screen.
    expect(screen.getByText(/NS · Night shift/)).toBeTruthy()
  })

  it('does nothing for a guard who is not on the roster', async () => {
    renderCards({ focusGuardId: 'nobody' })
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(document.querySelector('[data-focused="true"]')).toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})

describe('<DARMobileCards> ?guard= focus inside a collapsed area', () => {
  const areaRoster = () => [
    rosterRow({ post_id: 'p-lead', post_code: 'L1', post_name: 'Lead Post', guard_id: 'lead',
      area_id: 'a-1', area_name: 'North', area_sort: 1, area_lead_post_id: 'p-lead' }),
    rosterRow({ post_id: 'p-2', post_code: 'P2', post_name: 'Back Gate', guard_id: 'g-1',
      area_id: 'a-2', area_name: 'South', area_sort: 2, area_lead_post_id: 'p-other' }),
  ]
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('control: without ?guard= the supervisor\'s other area starts collapsed', () => {
    renderCards({ leadEmployeeId: 'lead' }, areaRoster())
    expect(screen.queryByRole('button', { name: /Back Gate/ })).toBeNull()
  })

  it('with ?guard= the area holding the guard opens, so the card exists to scroll to', () => {
    renderCards({ leadEmployeeId: 'lead', focusGuardId: 'g-1' }, areaRoster())
    expect(document.getElementById('dar-card-p-2-DS')).not.toBeNull()
    expect(document.querySelector('[data-focused="true"]')?.id).toBe('dar-card-p-2-DS')
  })
})
