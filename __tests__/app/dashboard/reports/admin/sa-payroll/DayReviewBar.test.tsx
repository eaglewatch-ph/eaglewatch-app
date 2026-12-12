import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const tick = vi.fn()
const untick = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/[id]/day-review-actions', () => ({
  tickSaPayrollDays: (...a: unknown[]) => tick(...a), untickSaPayrollDay: (...a: unknown[]) => untick(...a),
}))
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { toast } from '@/__tests__/helpers/sonner-mock'
import DayReviewBar, { type DayReviewBarProps } from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/DayReviewBar'

const DAY_FP = 'd'.repeat(64)
const base: DayReviewBarProps = {
  mode: 'active', dmcId: 'dmc-1', date: '2026-05-04', state: 'none', myReviewedAt: null, others: [],
  expectedSourceFingerprint: 'fp', expectedDayFingerprint: DAY_FP, nextHref: null, disabledReason: null,
}
const FAIL = 'Mark reviewed failed — check your connection and try again.'

describe('DayReviewBar', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { ping = stubPing(); refresh.mockClear(); push.mockClear(); breadcrumb.mockClear(); tick.mockReset(); untick.mockReset(); toast.error.mockClear() })
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

  it('hidden renders nothing', () => {
    const { container } = render(<DayReviewBar {...base} mode="hidden" />)
    expect(container).toBeEmptyDOMElement()
  })
  it('none: "Mark day reviewed" ticks THIS day with the page fingerprint, then refreshes once', async () => {
    tick.mockResolvedValue({ ok: true, data: { ticked: 1, dates: ['2026-05-04'] } })
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(tick).toHaveBeenCalledWith('dmc-1', ['2026-05-04'], 'fp', { '2026-05-04': DAY_FP })
  })
  it('a generic server refusal shows the server message and does not refresh', async () => {
    tick.mockResolvedValue({ error: 'This payroll is no longer pending.' })
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(await screen.findByText('This payroll is no longer pending.')).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })
  it('the payroll (ledger fingerprint) changed refusal: copy shown, action.rejected breadcrumb and ONE refresh, like the day-changed refusal', async () => {
    tick.mockResolvedValue({ error: 'Payroll changed while ticking — reload and check again.' })
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(await screen.findByText('Payroll changed while ticking — reload and check again.')).toBeInTheDocument()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:tick-day-changed')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('R1-B1: the server says the day changed while reading -> fixed copy, an action.rejected breadcrumb and ONE refresh so the admin sees the new content', async () => {
    tick.mockResolvedValue({ error: 'This day changed while you were reading — reload and check again.' })
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(await screen.findByText('This day changed while you were reading — reload and check again.')).toBeInTheDocument()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:tick-day-changed')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('R1-B1: with no rendered day fingerprint (a source failed) it sends none, so the server fails closed', async () => {
    tick.mockResolvedValue({ error: 'x' })
    render(<DayReviewBar {...base} expectedDayFingerprint={null} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(tick).toHaveBeenCalledWith('dmc-1', ['2026-05-04'], 'fp', {})
  })
  it('a rejected action (rule S): fixed copy, an action.rejected breadcrumb, ONE refresh, no exception text', async () => {
    tick.mockRejectedValue(new Error('secret stack text'))
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(await screen.findByText(FAIL)).toBeInTheDocument()
    expect(screen.queryByText(/secret stack text/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:tick-day')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it('a rejected action with the server unreachable (h34): fixed copy stays, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    tick.mockRejectedValue(new Error('secret stack text'))
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(await screen.findByText(FAIL)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(FAIL)).toBeInTheDocument()
  })
  it('current: shows who/when, Undo unticks; a rejected undo is rule S too', async () => {
    untick.mockRejectedValue(new Error('x'))
    render(<DayReviewBar {...base} state="current" myReviewedAt="2026-05-04T06:14:00.000Z" />)
    expect(screen.getByText(/Reviewed by you/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(untick).toHaveBeenCalledWith('dmc-1', '2026-05-04')
    expect(await screen.findByText('Undo failed — check your connection and try again.')).toBeInTheDocument()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:untick-day')
  })
  it('stale: "Changed since you ticked" + Re-tick', async () => {
    tick.mockResolvedValue({ ok: true, data: { ticked: 1, dates: ['2026-05-04'] } })
    render(<DayReviewBar {...base} state="stale" myReviewedAt="2026-05-04T06:14:00.000Z" />)
    expect(screen.getByText(/Changed since you ticked/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Re-tick' }))
    expect(tick).toHaveBeenCalledWith('dmc-1', ['2026-05-04'], 'fp', { '2026-05-04': DAY_FP })
  })
  it("other admins' ticks are small text and never replace my own state", () => {
    render(<DayReviewBar {...base} others={[{ name: 'Ana', reviewedAt: '2026-05-04T01:00:00.000Z' }]} />)
    expect(screen.getByText(/Also reviewed by Ana/)).toBeInTheDocument()
    // date + time, not a bare time of day (a tick from another day must not read ambiguously)
    expect(screen.getByText(/Also reviewed by Ana/)).toHaveTextContent(/May 4/)
    expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeEnabled()
  })
  it('disabled: no ticking on incomplete data, with the reason', () => {
    render(<DayReviewBar {...base} mode="disabled" disabledReason="Couldn't load visits for this day" />)
    expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeDisabled()
    expect(screen.getByText("Couldn't load visits for this day")).toBeInTheDocument()
  })
  it('disabled with several failures: one "Couldn\'t load <section> for this day" line each', () => {
    render(<DayReviewBar {...base} mode="disabled" disabledReason={"Couldn't load the payroll for this day\nCouldn't load visits for this day"} />)
    expect(screen.getByText("Couldn't load the payroll for this day")).toBeInTheDocument()
    expect(screen.getByText("Couldn't load visits for this day")).toBeInTheDocument()
  })
  it('disabled but I already ticked the day: the tick is still shown (no "Mark day reviewed"), Undo is disabled', () => {
    render(<DayReviewBar {...base} mode="disabled" state="none" myReviewedAt="2026-05-04T06:14:00.000Z" disabledReason="Couldn't load visits for this day" />)
    expect(screen.getByText(/Reviewed by you/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark day reviewed' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })
  it('a second click while the action is in flight is ignored (busy flag), and the write is not wrapped in a transition', async () => {
    let resolve!: (v: unknown) => void
    tick.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<DayReviewBar {...base} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeDisabled()
    resolve({ ok: true, data: { ticked: 1, dates: ['2026-05-04'] } })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(tick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeEnabled())
  })
  it('readonly (approved DMC): lists the ticks, no buttons', () => {
    render(<DayReviewBar {...base} mode="readonly" state="current" myReviewedAt="2026-05-04T06:14:00.000Z" others={[{ name: 'Ana', reviewedAt: '2026-05-04T01:00:00.000Z' }]} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(/Also reviewed by Ana/)).toBeInTheDocument()
  })
  it('after a successful tick the "Next unreviewed day" link is offered when there is one', () => {
    render(<DayReviewBar {...base} state="current" myReviewedAt="2026-05-04T06:14:00.000Z" nextHref="/x/day/2026-05-05" />)
    expect(screen.getByRole('link', { name: /Next unreviewed day/ })).toHaveAttribute('href', '/x/day/2026-05-05')
  })
  // A second click while the refreshed page is in flight would tick against the stale day fingerprint / state: the button stays locked until it lands,
  // which holds only when the refresh runs inside the bar's own transition (ok and a day-changed refusal both refresh).
  it.each([
    ['ok', { ok: true, data: { ticked: 1, dates: ['2026-05-04'] } }],
    ['day-changed refusal', { error: 'This day changed while you were reading — reload and check again.' }],
  ])('Mark day reviewed stays locked until the refreshed page lands (%s)', async (_n, result) => {
    tick.mockResolvedValue(result)
    const gate = holdNextRefresh(refresh)
    render(<RefreshGate><DayReviewBar {...base} /></RefreshGate>)
    await userEvent.click(screen.getByRole('button', { name: 'Mark day reviewed' }))
    await gate.started()
    expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeEnabled())
  })
})
