import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import VisitSpanFields from '../VisitSpanFields'
import VisitSpanSummary from '../VisitSpanSummary'

const TODAY = '2026-11-04'
const DATED = { visit_date: '2026-11-03', end_date: '2026-11-04', start_time: '23:30:00', end_time: '00:30:00' }
const LEGACY = { visit_date: null, end_date: null, start_time: '10:00:00', end_time: '11:00:00' }
const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement | null
const edit = (initial: typeof DATED | typeof LEGACY, isAdmin: boolean) =>
  render(<form><VisitSpanFields mode="edit" todayPht={TODAY} isAdmin={isAdmin} initial={initial} inputCls="i" labelCls="l" /></form>)

describe('VisitSpanFields (edit)', () => {
  it('a dated row shows all four fields read-only (still posted, not disabled) to a non-admin, with the hint', () => {
    edit(DATED, false)
    for (const n of ['visit_date', 'end_date', 'start_time', 'end_time']) {
      expect(field(n)).toHaveAttribute('readonly')
      expect(field(n)).not.toBeDisabled()
    }
    expect([field('visit_date')!.value, field('end_date')!.value, field('start_time')!.value, field('end_time')!.value])
      .toEqual(['2026-11-03', '2026-11-04', '23:30', '00:30'])
    expect(field('visit_fields_v')!.value).toBe('1')
    expect(screen.getByText('Only an admin can change the visit date or times.')).toBeInTheDocument()
    expect(screen.getByTestId('visit-duration')).toHaveTextContent('1 h 0 min (overnight)')
  })

  it('a dated row is editable for an admin, without the hint', () => {
    edit(DATED, true)
    expect(field('visit_date')).not.toHaveAttribute('readonly')
    expect(field('start_time')).not.toHaveAttribute('readonly')
    expect(screen.queryByText('Only an admin can change the visit date or times.')).toBeNull()
  })

  it('an unchanged long dated row needs no confirmation; an admin who changes its span must tick one', () => {
    const long = { ...DATED, visit_date: '2026-11-04', start_time: '08:00:00', end_time: '15:00:00' }
    const ro = edit(long, false)
    expect(field('visit_long_confirmed')).toBeNull()
    ro.unmount()
    const adm = edit(long, true)
    expect(field('visit_long_confirmed')).toBeNull()
    fireEvent.change(field('end_time')!, { target: { value: '16:00' } })
    expect(field('visit_long_confirmed')).toHaveAttribute('type', 'checkbox')
    expect(screen.getByLabelText('Yes, this visit really took 8 h 0 min')).toBeInTheDocument()
    adm.unmount()
  })

  it('an admin adding dates to a legacy row must tick the confirmation for a span over 6 h (the server requires it); a short span needs none', () => {
    edit(LEGACY, true)
    fireEvent.click(screen.getByRole('button', { name: 'Add visit dates' }))
    fireEvent.change(field('visit_date')!, { target: { value: '2026-11-04' } })
    fireEvent.change(field('start_time')!, { target: { value: '08:00' } })
    fireEvent.change(field('end_time')!, { target: { value: '15:00' } })
    expect(field('visit_long_confirmed')).toHaveAttribute('type', 'checkbox')
    expect(screen.getByLabelText('Yes, this visit really took 7 h 0 min')).toBeInTheDocument()
    fireEvent.change(field('end_time')!, { target: { value: '10:00' } })
    expect(field('visit_long_confirmed')).toBeNull()
  })

  it('a legacy row whose dates are not being added never shows the confirmation', () => {
    edit({ ...LEGACY, start_time: '08:00:00', end_time: '15:00:00' }, true)
    expect(field('visit_long_confirmed')).toBeNull()
  })

  it('a legacy row gives a non-admin no date inputs and still posts the version marker', () => {
    edit(LEGACY, false)
    expect(field('visit_date')).toBeNull()
    expect(field('end_date')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add visit dates' })).toBeNull()
    expect(field('start_time')!.value).toBe('10:00')
    expect(field('visit_fields_v')!.value).toBe('1')
  })

  it('a legacy row lets an admin add visit dates, with the same lock/bump behaviour', () => {
    edit(LEGACY, true)
    expect(field('visit_date')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add visit dates' }))
    fireEvent.change(field('visit_date')!, { target: { value: '2026-11-02' } })
    expect(field('end_date')!.value).toBe('2026-11-02')
    fireEvent.change(field('start_time')!, { target: { value: '23:30' } })
    fireEvent.change(field('end_time')!, { target: { value: '00:30' } })
    expect(field('end_date')!.value).toBe('2026-11-03')
    fireEvent.click(screen.getByRole('button', { name: "Don't add visit dates" }))
    expect(field('visit_date')).toBeNull()
  })
})

describe('VisitSpanSummary', () => {
  it('prints the dated span with duration and overnight', () => {
    render(<VisitSpanSummary row={DATED} />)
    expect(document.body).toHaveTextContent('11:30 PM')
    expect(document.body).toHaveTextContent('12:30 AM')
    expect(document.body).toHaveTextContent('(1 h 0 min, overnight)')
    expect(document.querySelectorAll('time[datetime^="2026-11-0"]').length).toBeGreaterThanOrEqual(2)
  })
  it('renders nothing for a legacy row', () => {
    const { container } = render(<VisitSpanSummary row={LEGACY} />)
    expect(container).toBeEmptyDOMElement()
  })
  it('a dated row whose Time Spent disagrees gets the amber note; payroll counts the visit times', () => {
    render(<VisitSpanSummary row={DATED} timeSpentMins={120} />)
    expect(screen.getByTestId('visit-time-spent-hint')).toHaveTextContent(
      'Time Spent was entered as 2 h 0 min — the visit times above are what payroll counts.',
    )
  })
  it('shows no note when Time Spent matches (within 15 min) or is missing', () => {
    const a = render(<VisitSpanSummary row={DATED} timeSpentMins={70} />)
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
    a.unmount()
    render(<VisitSpanSummary row={DATED} timeSpentMins={null} />)
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
  })
  it('a legacy row never shows the note, even with a Time Spent value', () => {
    const { container } = render(<VisitSpanSummary row={LEGACY} timeSpentMins={600} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('VisitSpanFields time-spent hint', () => {
  const OVERNIGHT = { start: '23:30', end: '01:30' }   // 2 h 0 min across midnight
  const fill = (timeSpentMins?: number | null) => {
    const r = render(<form><VisitSpanFields mode="new" todayPht={TODAY} inputCls="i" labelCls="l" timeSpentMins={timeSpentMins} /></form>)
    fireEvent.change(field('start_time')!, { target: { value: OVERNIGHT.start } })
    fireEvent.change(field('end_time')!, { target: { value: OVERNIGHT.end } })
    return r
  }
  it('shows a non-blocking amber status note naming both durations when Time Spent disagrees', () => {
    fill(60)
    const hint = screen.getByTestId('visit-time-spent-hint')
    expect(hint).toHaveAttribute('role', 'status')
    expect(hint).toHaveTextContent(
      'Time Spent says 1 h 0 min, but the visit times add up to 2 h 0 min. Payroll counts the visit times — check AM/PM, or correct Time Spent.',
    )
  })
  it('stays quiet when Time Spent matches the span', () => {
    fill(120)
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
  })
  it('stays quiet when Time Spent is not given', () => {
    fill()
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
  })
  it('stays quiet when the span itself is invalid (the error already speaks)', () => {
    render(<form><VisitSpanFields mode="new" todayPht={TODAY} inputCls="i" labelCls="l" timeSpentMins={30} /></form>)
    fireEvent.change(field('start_time')!, { target: { value: '08:00' } })
    fireEvent.change(field('end_time')!, { target: { value: '21:00' } })   // 13 h: over the 12 h cap
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByTestId('visit-time-spent-hint')).toBeNull()
  })
  it('a non-admin on a dated row gets the read-only wording', () => {
    render(<form><VisitSpanFields mode="edit" todayPht={TODAY} isAdmin={false} initial={DATED} inputCls="i" labelCls="l" timeSpentMins={180} /></form>)
    expect(screen.getByTestId('visit-time-spent-hint')).toHaveTextContent(
      "Time Spent says 3 h 0 min, but the visit times add up to 1 h 0 min. Payroll counts the visit times — correct Time Spent if it's wrong, or ask an admin to fix the times.",
    )
  })
  it('an admin editing a dated row gets the check-AM/PM wording', () => {
    render(<form><VisitSpanFields mode="edit" todayPht={TODAY} isAdmin initial={DATED} inputCls="i" labelCls="l" timeSpentMins={180} /></form>)
    expect(screen.getByTestId('visit-time-spent-hint')).toHaveTextContent('check AM/PM, or correct Time Spent.')
  })
})

describe('VisitSpanFields (new)', () => {
  const mk = (isAdmin: boolean) => render(<form><VisitSpanFields mode="new" todayPht={TODAY} isAdmin={isAdmin} inputCls="i" labelCls="l" /></form>)
  it('limits an SA to the last 7 days; an admin may back-date further but never into the future', () => {
    const sa = mk(false)
    expect(field('visit_date')!.min).toBe('2026-10-28')
    sa.unmount()
    mk(true)
    expect(field('visit_date')!.min).toBe('')
    expect(field('visit_date')!.max).toBe(TODAY)
  })
})

describe('VisitSpanFields (new): locked payroll period notice', () => {
  const NOW_DAY = '2026-11-05'
  const lockRow = (over: Partial<{ review_status: string; submitted_at: string | null }> = {}) => ({
    payroll_period_id: 'p-1',
    submitted_at: '2026-11-01T01:00:00Z',
    review_status: 'pending',
    payroll_periods: { start_date: '2026-10-26', end_date: '2026-11-03', period_code: 'NOV-A' },
    ...over,
  })
  const fresh = (visitLock: React.ComponentProps<typeof VisitSpanFields>['visitLock'], mode: 'new' | 'edit' = 'new') =>
    render(
      <form>
        <VisitSpanFields
          mode={mode} todayPht={NOW_DAY} inputCls="i" labelCls="l" visitLock={visitLock}
          initial={mode === 'edit' ? DATED : undefined}
        />
      </form>,
    )
  const setDate = (v: string) => fireEvent.change(field('visit_date')!, { target: { value: v } })

  it('appears and disappears as the Visit Date changes (submitted, with the Withdraw steps and a link to the period)', () => {
    fresh({ state: 'checked', rows: [lockRow()] })
    // Default date is today (2026-11-05): outside the period, so no notice.
    expect(screen.queryByTestId('visit-lock-banner')).toBeNull()
    setDate('2026-11-02')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Payroll period NOV-A is already submitted, so an inspection dated this day will be refused. Open SA Payroll and tap Withdraw submission, file this inspection, then submit again.')
    expect(screen.getByRole('link', { name: /Open SA Payroll/ })).toHaveAttribute('href', '/dashboard/reports/securityassistant/payroll?period=p-1')
    setDate('2026-11-04')
    expect(screen.queryByTestId('visit-lock-banner')).toBeNull()
  })

  it('approved: its own wording, no link', () => {
    fresh({ state: 'checked', rows: [lockRow({ review_status: 'approved' })] })
    setDate('2026-11-02')
    expect(screen.getByRole('alert')).toHaveTextContent('Payroll period NOV-A has already been approved, so an inspection dated this day will be refused. Check the visit date, or ask an admin to record it.')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('a denied period shows nothing', () => {
    fresh({ state: 'checked', rows: [] })
    setDate('2026-11-02')
    expect(screen.queryByTestId('visit-lock-banner')).toBeNull()
  })

  it('unknown shows the amber status notice and blocks nothing', () => {
    fresh({ state: 'unknown' })
    const note = screen.getByRole('status')
    expect(note).toHaveTextContent("Couldn't check whether this visit date's payroll period is already submitted.")
    expect(field('visit_date')).not.toBeDisabled()
    expect(field('start_time')).not.toBeDisabled()
  })

  it('a lock leaves every field editable (advance notice only)', () => {
    fresh({ state: 'checked', rows: [lockRow()] })
    setDate('2026-11-02')
    for (const n of ['visit_date', 'end_date', 'start_time', 'end_time']) expect(field(n)).not.toBeDisabled()
  })

  it('no lock data (admin / no SA record) shows nothing', () => {
    fresh(null)
    setDate('2026-11-02')
    expect(screen.queryByTestId('visit-lock-banner')).toBeNull()
  })

  it('never shows in edit mode, even with lock data for the stored date', () => {
    fresh({ state: 'checked', rows: [lockRow()] }, 'edit')
    expect(screen.queryByTestId('visit-lock-banner')).toBeNull()
  })
})
