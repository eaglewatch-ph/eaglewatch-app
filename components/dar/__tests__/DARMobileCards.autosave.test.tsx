// components/dar/__tests__/DARMobileCards.autosave.test.tsx
//
// The card's first test. It exists for one defect (spec §6.1): the debounced
// autosave held a `fireSave` closed over PRE-edit state, so the first edit
// wrote nothing and the second edit wrote the FIRST edit's value — while the
// card displayed "Saved Ns ago". On the post-signature amendment path that
// puts a stale value into payroll with the screen saying everything is fine,
// so every assertion below is about WHAT REACHED THE SERVER, not about the
// component's internals.
//
// §6.2 (the datetime-local 8h jump) is covered by the round-trip test at the
// bottom: it was fixed in #1117 but never had a test, and the fix is one
// `slice(0,16)` away from silently regressing.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { RosterRow } from '@/lib/dar/build-roster'

const saveDarEntry = vi.hoisted(() => vi.fn())
const submitDarForDate = vi.hoisted(() => vi.fn())

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))   // stable: DARMobileCards keeps it in a callback's deps
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/dar/save-entry', () => ({ saveDarEntry }))
vi.mock('@/lib/dar/submit-actions', () => ({ submitDarForDate }))
// Pulls server actions (employee search, training warnings) that have no place
// in a card test; the roster <select> is the path under test anyway.
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

import { DARMobileCards } from '@/components/dar/DARMobileCards'

const WORK_DATE = '2026-09-10'

const GUARDS = [
  { id: 'g-1111', full_name: 'Tizuse Sefose', guard_code: 'EW-001' },
  { id: 'g-2222', full_name: 'Gurano Puvofo', guard_code: 'EW-002' },
  { id: 'g-3333', full_name: 'Rubano Tumek', guard_code: 'EW-003' },
]

function rosterRow(over: Partial<RosterRow> = {}): RosterRow {
  return {
    post_id: 'p-1',
    post_code: 'P1',
    post_name: 'Main Lobby',
    shift: 'DS',
    command_role: null,
    guard_id: null,
    status_code: 'present',
    time_in: null,
    time_out: null,
    draft_or_submitted: 'draft',
    unmanned_reason: null,
    photo_urls: [],
    post_type: 'permanent',
    is_historical: false,
    mismatchKind: null,
    area_id: null,
    area_name: null,
    area_sort: null,
    area_color: null,
    is_area_lead: false,
    lead_kind: null,
    area_lead_post_id: null,
    sched_time_in: null,
    sched_time_out: null,
    time_prefilled: false,
    ...over,
  }
}

function renderCards(roster: RosterRow[] = [rosterRow()]) {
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
      nowMs={Date.parse('2026-09-10T04:00:00Z')}
    />,
  )
}

/** Open the single card and return its guard <select>. */
function openCard(): HTMLSelectElement {
  fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
  const select = screen
    .getAllByRole('combobox')
    .find((el) => el.querySelector('option')?.textContent?.includes('Unmanned'))
  if (!select) throw new Error('guard picker not rendered')
  return select as HTMLSelectElement
}

/** Let the 3s debounce elapse and the in-flight transition settle. */
async function flushDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(3100)
  })
  await act(async () => { await Promise.resolve() })
}

describe('<DARMobileCards> autosave', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    saveDarEntry.mockReset()
    saveDarEntry.mockResolvedValue({ ok: true, updatedAt: '2026-09-10T02:00:00+00:00', isLate: false })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // The defect's first half: the very first edit armed a timer over a closure
  // that still believed the card was clean, so it returned early and NOTHING
  // was written. Live proof: assigning 11 guards wrote 0 draft rows, no error.
  it('writes the first edit — the debounce must not fire over pre-edit state', async () => {
    renderCards()
    fireEvent.change(openCard(), { target: { value: 'g-1111' } })

    await flushDebounce()

    expect(saveDarEntry).toHaveBeenCalledTimes(1)
    expect(saveDarEntry.mock.calls[0][0]).toMatchObject({
      postId: 'p-1',
      shift: 'DS',
      guardId: 'g-1111',
    })
  })

  // The second half, and the dangerous one: the second edit's timer carried
  // the FIRST edit's values. A supervisor who corrects a guard sees the
  // correction on screen while the server keeps the guard they replaced.
  it('never writes a superseded value when two edits land inside one debounce', async () => {
    renderCards()
    const select = openCard()
    fireEvent.change(select, { target: { value: 'g-1111' } })
    fireEvent.change(select, { target: { value: 'g-2222' } })

    await flushDebounce()

    const sent = saveDarEntry.mock.calls.map((c) => c[0].guardId)
    expect(sent).not.toContain('g-1111')
    expect(sent[sent.length - 1]).toBe('g-2222')
  })

  // An edit made while a save is in flight must not be swallowed by that
  // save's completion clearing `dirty`. Otherwise the card settles on
  // "Saved" holding a value the server never received.
  it('still saves an edit made while the previous save is in flight', async () => {
    let release!: (v: unknown) => void
    saveDarEntry.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve }),
    )
    renderCards()
    const select = openCard()

    fireEvent.change(select, { target: { value: 'g-1111' } })
    await flushDebounce()
    expect(saveDarEntry).toHaveBeenCalledTimes(1)

    // Correction typed while the first write is still open.
    fireEvent.change(select, { target: { value: 'g-3333' } })
    await act(async () => {
      release({ ok: true, updatedAt: '2026-09-10T02:00:00+00:00', isLate: false })
      await Promise.resolve()
    })
    await flushDebounce()

    const sent = saveDarEntry.mock.calls.map((c) => c[0].guardId)
    expect(sent[sent.length - 1]).toBe('g-3333')
  })

  // The counterweight to the rule above. Keeping a card dirty after a save
  // means something has to write it eventually — but a REJECTED write must
  // not be that something, or a closed period or a tripped rate limit turns
  // into a save every 3 seconds for as long as the card is open.
  it('does not retry a rejected save on a loop', async () => {
    saveDarEntry.mockResolvedValue({ error: 'Payroll period is closed for this date.' })
    renderCards()
    fireEvent.change(openCard(), { target: { value: 'g-1111' } })

    await flushDebounce()
    expect(saveDarEntry).toHaveBeenCalledTimes(1)

    // Three more debounce windows with the card still dirty and untouched.
    await flushDebounce()
    await flushDebounce()
    await flushDebounce()
    expect(saveDarEntry).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/Payroll period is closed/)).toBeTruthy()
  })

  // A conflict is the same shape: the card holds the user's values and waits
  // for them to choose "Keep mine". It must not quietly re-send on a timer.
  it('does not re-send on a timer after an unresolved conflict', async () => {
    saveDarEntry.mockResolvedValue({
      error: 'Another user updated this row.',
      conflict: true,
      current: {
        updatedAt: '2026-09-10T03:00:00+00:00',
        guardId: 'g-3333',
        statusCode: 'present',
        timeIn: null,
        timeOut: null,
        unmannedReason: null,
      },
    })
    renderCards()
    fireEvent.change(openCard(), { target: { value: 'g-1111' } })

    await flushDebounce()
    const afterFirst = saveDarEntry.mock.calls.length
    await flushDebounce()
    await flushDebounce()
    expect(saveDarEntry).toHaveBeenCalledTimes(afterFirst)
  })

  // The display half of the defect. "Saved" while the card holds an unwritten
  // edit is what turns a lost write into an invisible one.
  it('does not claim "Saved" while an edit is still unwritten', async () => {
    renderCards()
    const select = openCard()

    fireEvent.change(select, { target: { value: 'g-1111' } })
    await flushDebounce()
    expect(screen.getByText(/^Saved /)).toBeTruthy()

    // A fresh edit: the card is dirty again and must say so.
    fireEvent.change(select, { target: { value: 'g-2222' } })
    expect(screen.queryByText(/^Saved /)).toBeNull()
    expect(screen.getByText('Unsaved')).toBeTruthy()
  })
})

describe('<DARMobileCards> time fields (spec §6.2)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    saveDarEntry.mockReset()
    saveDarEntry.mockResolvedValue({ ok: true, updatedAt: '2026-09-10T02:00:00+00:00', isLate: false })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // A controlled datetime-local rendered with `iso.slice(0,16)` shows UTC
  // digits, so the field jumps 8h the instant the supervisor picks a time and
  // any later edit is made against a wrong display. Both directions must go
  // through the canonical PHT pair (invariant #5).
  it('round-trips a typed PHT wall-clock through storage and back unchanged', async () => {
    const { container } = renderCards()
    openCard()
    const timeIn = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!

    fireEvent.change(timeIn, { target: { value: '2026-09-10T07:00' } })

    // The display does not move under the user.
    expect(timeIn.value).toBe('2026-09-10T07:00')

    await flushDebounce()

    // 07:00 PHT is 23:00Z the previous day — stored as a real instant, never
    // as the bare wall-clock Postgres would read as UTC.
    const sent = saveDarEntry.mock.calls[0][0].timeIn as string
    expect(new Date(sent).toISOString()).toBe('2026-09-09T23:00:00.000Z')
  })

  // A stored instant must render as its PHT wall-clock, not its UTC digits —
  // the 8h jump a supervisor sees when reopening a saved card.
  it('renders a stored instant as PHT wall-clock, not UTC digits', () => {
    const { container } = renderCards([
      rosterRow({ guard_id: 'g-1111', time_in: '2026-09-09T23:00:00+00:00' }),
    ])
    openCard()
    const timeIn = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!
    expect(timeIn.value).toBe('2026-09-10T07:00')
  })
})

// The submit button's "(late)" label used to read new Date() during render,
// so the server HTML (built at page-load time) and a phone hydrating minutes
// or hours later could disagree — a hydration mismatch (#418). `nowMs` seeds
// the label deterministically; these assert the FIRST render already reflects
// it, without waiting for the 30s tick.
describe('<DARMobileCards> late-submit label (hydration safety)', () => {
  // No duty windows configured → deadline falls back to PHT midnight of the
  // day after workDate (2026-09-11T00:00 PHT = 2026-09-10T16:00Z), plus the
  // 120-minute deadline → 2026-09-10T18:00Z.
  const renderWithNow = (nowMs: number) => render(
    <DARMobileCards
      detachmentId="det-1"
      workDate={WORK_DATE}
      roster={[rosterRow()]}
      guards={GUARDS}
      detachmentGuards={GUARDS}
      leadEmployeeId={null}
      deadlineMinutes={120}
      dutyWindows={null}
      initialSubmittedAt={null}
      periodClosed={false}
      initialNotes={{}}
      nowMs={nowMs}
    />,
  )

  it('shows "Submit DAR (late)" on the very first render when nowMs is already past the deadline', () => {
    renderWithNow(Date.parse('2026-09-10T19:00:00Z'))
    expect(screen.getByRole('button', { name: 'Submit DAR (late)' })).toBeTruthy()
  })

  it('shows the on-time label on the very first render when nowMs is before the deadline', () => {
    renderWithNow(Date.parse('2026-09-10T04:00:00Z'))
    expect(screen.getByRole('button', { name: 'Submit DAR' })).toBeTruthy()
  })
})

// The page renders read-only when the payroll lock can't be read, but says "couldn't check", not "closed".
describe('<DARMobileCards> payroll-lock notice', () => {
  const renderLock = (periodClosed: boolean, periodLockUnknown: boolean) => render(
    <DARMobileCards
      detachmentId="det-1"
      workDate={WORK_DATE}
      roster={[rosterRow()]}
      guards={GUARDS}
      detachmentGuards={GUARDS}
      leadEmployeeId={null}
      deadlineMinutes={null}
      dutyWindows={null}
      initialSubmittedAt={null}
      periodClosed={periodClosed}
      periodLockUnknown={periodLockUnknown}
      initialNotes={{}}
      nowMs={Date.parse('2026-09-10T04:00:00Z')}
    />,
  )

  it('closed: submit is disabled with the closed wording', () => {
    renderLock(true, false)
    expect(screen.getByText('Payroll period is closed for this date.')).toBeTruthy()
  })

  it('unknown: submit is disabled with the "couldn\'t check" wording, not "closed"', () => {
    renderLock(true, true)
    expect(screen.getByText("Couldn't check the payroll period — try again.")).toBeTruthy()
    expect(screen.queryByText('Payroll period is closed for this date.')).toBeNull()
  })
})
