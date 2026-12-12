import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const tick = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/[id]/day-review-actions', () => ({ tickSaPayrollDays: (...a: unknown[]) => tick(...a) }))
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { toast } from '@/__tests__/helpers/sonner-mock'
import DayReviewSummary from '@/app/dashboard/reports/admin/sa-payroll/[id]/DayReviewSummary'

// The four days the detail page shows as not current, each with the day fingerprint it rendered.
const REMAINING = { '2026-05-13': 'a'.repeat(64), '2026-05-14': 'b'.repeat(64), '2026-05-15': 'c'.repeat(64), '2026-05-16': 'd'.repeat(64) }
const base = { dmcId: 'dmc-1', reviewed: 12, total: 16, expectedSourceFingerprint: 'fp', remainingDays: REMAINING, canTick: true }
const CONTENT = <div data-testid="day-content">server-rendered day sections</div>
const open = async () => { await userEvent.click(screen.getByRole('button', { name: 'Mark all remaining days reviewed' })); await dialog() }

describe('DayReviewSummary', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { ping = stubPing(); refresh.mockClear(); breadcrumb.mockClear(); tick.mockReset(); toast.error.mockClear() })
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
  it('R2-F1: the days are shown in a collapsed disclosure and Mark all is its LAST element, reachable only after the content it certifies', () => {
    const { container } = render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    const details = container.querySelector('details')!
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')!.textContent).toBe('Review the 4 remaining days')
    const btn = screen.getByRole('button', { name: 'Mark all remaining days reviewed' })
    expect(details.contains(btn)).toBe(true)
    expect(details.contains(screen.getByTestId('day-content'))).toBe(true)
    // content first, then the button (document order)
    expect(screen.getByTestId('day-content').compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('R3-F1: the summary carries a sighted expand cue like the sibling disclosure: aria-hidden chevron that rotates when open, native marker hidden', () => {
    const { container } = render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    const summary = container.querySelector('summary')!
    const chevron = summary.querySelector('svg[aria-hidden="true"]')
    expect(chevron).not.toBeNull()
    expect(chevron!.getAttribute('class')).toContain('group-open:rotate-90')
    expect(summary.className).toContain('[&::-webkit-details-marker]:hidden')
    expect(container.querySelector('details')!.className).toContain('group')
  })
  it('R2-F1: singular heading for one day', () => {
    const { container } = render(<DayReviewSummary {...base} remainingDays={{ '2026-05-16': 'd'.repeat(64) }}>{CONTENT}</DayReviewSummary>)
    expect(container.querySelector('summary')!.textContent).toBe('Review the 1 remaining day')
  })
  it('R2-F1: with no day content to show (nothing was rendered for the admin) there is no disclosure and NO Mark all (fail closed)', () => {
    const { container } = render(<DayReviewSummary {...base} />)
    expect(container.querySelector('details')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Mark all remaining days reviewed' })).toBeNull()
    expect(screen.getByText('12 of 16 days reviewed by you')).toBeInTheDocument()
  })
  it('counter text', () => {
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    expect(screen.getByText('12 of 16 days reviewed by you')).toBeInTheDocument()
  })
  it('asks first; nothing is saved until confirmed; confirming ticks exactly the days the page showed, with the fingerprints it rendered, and refreshes once', async () => {
    tick.mockResolvedValue({ ok: true, data: { ticked: 4, dates: [] } })
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    expect(tick).not.toHaveBeenCalled()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(tick).toHaveBeenCalledWith('dmc-1', Object.keys(REMAINING), 'fp', REMAINING)
  })
  it('a rejected action: fixed copy, action.rejected breadcrumb, one refresh', async () => {
    tick.mockRejectedValue(new Error('internal secret'))
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    expect(await screen.findByText('Mark all failed — check your connection and try again.')).toBeInTheDocument()
    expect(screen.queryByText(/internal secret/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:tick-all-days')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it('a rejected action with the server unreachable (h34): fixed copy stays, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    tick.mockRejectedValue(new Error('secret stack text'))
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    expect(await screen.findByText('Mark all failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Mark all failed — check your connection and try again.')).toBeInTheDocument()
  })
  it('R1-B1: the server says days changed while reading -> that copy, an action.rejected breadcrumb and ONE refresh', async () => {
    tick.mockResolvedValue({ error: 'Some days changed while you were reading — reload and check again.' })
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    expect(await screen.findByText('Some days changed while you were reading — reload and check again.')).toBeInTheDocument()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:tick-all-days-changed')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('the confirm text counts the days the page listed, not total - reviewed', async () => {
    render(<DayReviewSummary {...base} remainingDays={{ '2026-05-16': 'd'.repeat(64) }}>{CONTENT}</DayReviewSummary>)
    await open()
    expect(await screen.findByText(/the 1 day still to review/)).toBeInTheDocument()
  })
  it('a generic server refusal is shown as is, with no refresh', async () => {
    tick.mockResolvedValue({ error: 'This payroll is no longer pending.' })
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    expect(await screen.findByText('This payroll is no longer pending.')).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })
  it('the payroll (ledger fingerprint) changed refusal: copy shown, action.rejected breadcrumb and ONE refresh', async () => {
    tick.mockResolvedValue({ error: 'Payroll changed while ticking — reload and check again.' })
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    expect(await screen.findByText('Payroll changed while ticking — reload and check again.')).toBeInTheDocument()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:tick-all-days-changed')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('busy: the button is disabled while the action runs, the action runs once, one refresh after it settles', async () => {
    const d = deferred<{ ok: true; data: { ticked: number; dates: string[] } }>()
    tick.mockReturnValue(d.promise)
    render(<DayReviewSummary {...base}>{CONTENT}</DayReviewSummary>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    const btn = screen.getByRole('button', { name: 'Mark all remaining days reviewed' })
    await waitFor(() => expect(btn).toBeDisabled())
    await userEvent.click(btn)
    expect(tick).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    d.resolve({ ok: true, data: { ticked: 4, dates: [] } })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(tick).toHaveBeenCalledTimes(1)
  })
  it('no button when everything is reviewed or the viewer cannot tick', () => {
    const { rerender } = render(<DayReviewSummary {...base} reviewed={16} remainingDays={{}}>{CONTENT}</DayReviewSummary>)
    expect(screen.queryByRole('button', { name: 'Mark all remaining days reviewed' })).toBeNull()
    rerender(<DayReviewSummary {...base} canTick={false}>{CONTENT}</DayReviewSummary>)
    expect(screen.queryByRole('button', { name: 'Mark all remaining days reviewed' })).toBeNull()
  })
  // A second Mark all while the refreshed list is in flight would tick against the stale remaining days: the button stays locked until the page lands.
  it.each([
    ['ok', { ok: true, data: { ticked: 4, dates: [] } }],
    ['day-changed refusal', { error: 'This day changed while you were reading — reload and check again.' }],
  ])('Mark all stays locked until the refreshed page lands (%s)', async (_n, result) => {
    tick.mockResolvedValue(result)
    const gate = holdNextRefresh(refresh)
    render(<RefreshGate><DayReviewSummary {...base}>{CONTENT}</DayReviewSummary></RefreshGate>)
    await open()
    await userEvent.click(await dialogBtn('Mark reviewed'))
    await gate.started()
    expect(screen.getByRole('button', { name: 'Mark all remaining days reviewed' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark all remaining days reviewed' })).toBeEnabled())
  })
})
