// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const flagSaPayrollDay = vi.fn()
const clearSaPayrollDayFlag = vi.fn()
const refresh = vi.fn()
const breadcrumb = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/[id]/day-flag-actions', () => ({
  flagSaPayrollDay: (...a: unknown[]) => flagSaPayrollDay(...a),
  clearSaPayrollDayFlag: (...a: unknown[]) => clearSaPayrollDayFlag(...a),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import { FLAG_ALREADY_CLEARED, FLAG_ALREADY_OPEN, FLAG_NOT_PENDING } from '@/lib/sa-payroll/day-flag-copy'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { toast } from '@/__tests__/helpers/sonner-mock'
import FlagDayPanel from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/FlagDayPanel'

const BASE = { dmcId: 'dmc-1', workDate: '2026-11-03', flag: null, canFlag: true, canClear: true, hiddenReason: null }
const FLAG = { id: 'flag-1', note: 'End of duty looks wrong', flaggedByName: 'Ana Reyes', flaggedAt: '2026-11-03T06:00:00.000Z' }

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('FlagDayPanel: new flag', () => {
  it('sends the typed note for this day, clears the box and refreshes once on success', async () => {
    flagSaPayrollDay.mockResolvedValue({ ok: true, data: { flagId: 'f', notified: true } })
    render(<FlagDayPanel {...BASE} />)
    const box = screen.getByLabelText(/Note for the SA/) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'End of duty looks wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    await waitFor(() => expect(flagSaPayrollDay).toHaveBeenCalledWith('dmc-1', '2026-11-03', 'End of duty looks wrong'))
    await waitFor(() => expect(box.value).toBe(''))
    // The actions do not revalidate the admin pages (h21), so the panel's own single refresh shows the new flag.
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it('tells the admin when the flag saved but the SA could not be notified', async () => {
    flagSaPayrollDay.mockResolvedValue({ ok: true, data: { flagId: 'f', notified: false } })
    render(<FlagDayPanel {...BASE} />)
    fireEvent.change(screen.getByLabelText(/Note for the SA/), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    expect((await screen.findByRole('status')).textContent).toBe('Flag saved, but the SA could not be notified. Clear and flag again to resend.')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it.each([
    [FLAG_ALREADY_OPEN],
    [FLAG_NOT_PENDING],
  ])('a stale refusal (%s) is shown, keeps the typed note, leaves a breadcrumb and refreshes exactly once', async (stale) => {
    flagSaPayrollDay.mockResolvedValue({ error: stale })
    render(<FlagDayPanel {...BASE} />)
    const box = screen.getByLabelText(/Note for the SA/) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    expect((await screen.findByRole('alert')).textContent).toBe(stale)
    expect(box.value).toBe('keep me')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:flag-day-stale')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it.each([['Could not flag this day — try again.'], ['slow down']])('a non-stale returned error (%s) is shown, keeps the note and does not refresh', async (msg) => {
    flagSaPayrollDay.mockResolvedValue({ error: msg })
    render(<FlagDayPanel {...BASE} />)
    const box = screen.getByLabelText(/Note for the SA/) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    expect((await screen.findByRole('alert')).textContent).toBe(msg)
    expect(box.value).toBe('keep me')
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
  it('a thrown action shows fixed copy, a breadcrumb and exactly one refresh', async () => {
    flagSaPayrollDay.mockRejectedValue(new Error('network down: secret detail'))
    render(<FlagDayPanel {...BASE} />)
    fireEvent.change(screen.getByLabelText(/Note for the SA/), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Flag failed — check your connection and try again.')
    expect(alert.textContent).not.toContain('secret')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:flag-day')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it('a thrown action with the server unreachable (h34): fixed copy stays, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    flagSaPayrollDay.mockRejectedValue(new Error('network down: secret detail'))
    render(<FlagDayPanel {...BASE} />)
    fireEvent.change(screen.getByLabelText(/Note for the SA/), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Flag failed — check your connection and try again.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('Flag failed — check your connection and try again.')
  })
  it('the button stays disabled for an empty or whitespace-only note and the box caps at 500 characters', () => {
    render(<FlagDayPanel {...BASE} />)
    const button = screen.getByRole('button', { name: 'Flag this day' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Note for the SA/), { target: { value: '   ' } })
    expect(button.disabled).toBe(true)
    expect((screen.getByLabelText(/Note for the SA/) as HTMLTextAreaElement).maxLength).toBe(500)
  })
  it('hides the form and says why when the admin cannot flag', () => {
    render(<FlagDayPanel {...BASE} canFlag={false} hiddenReason="This payroll is no longer pending." />)
    expect(screen.queryByLabelText(/Note for the SA/)).toBeNull()
    expect(screen.getByText('This payroll is no longer pending.')).toBeTruthy()
  })
})

describe('FlagDayPanel: open flag', () => {
  it('shows who flagged it and the note, and no second form', () => {
    render(<FlagDayPanel {...BASE} flag={FLAG} />)
    expect(screen.getByText(/Flagged by Ana Reyes/)).toBeTruthy()
    expect(screen.getByText('End of duty looks wrong')).toBeTruthy()
    expect(screen.queryByLabelText(/Note for the SA/)).toBeNull()
  })
  it('Clear flag calls the action with the flag id and refreshes once', async () => {
    clearSaPayrollDayFlag.mockResolvedValue({ ok: true, data: { flagId: 'flag-1' } })
    render(<FlagDayPanel {...BASE} flag={FLAG} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear flag' }))
    await waitFor(() => expect(clearSaPayrollDayFlag).toHaveBeenCalledWith('flag-1'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  it.each([
    [FLAG_ALREADY_CLEARED],
    [FLAG_NOT_PENDING],
  ])('a stale clear refusal (%s) is shown, leaves a breadcrumb and refreshes exactly once', async (stale) => {
    clearSaPayrollDayFlag.mockResolvedValue({ error: stale })
    render(<FlagDayPanel {...BASE} flag={FLAG} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear flag' }))
    expect((await screen.findByRole('alert')).textContent).toBe(stale)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:clear-flag-stale')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('a non-stale clear error (rate limit) is shown without a breadcrumb or refresh', async () => {
    clearSaPayrollDayFlag.mockResolvedValue({ error: 'slow down' })
    render(<FlagDayPanel {...BASE} flag={FLAG} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear flag' }))
    expect((await screen.findByRole('alert')).textContent).toBe('slow down')
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
  it('no Clear button when the viewer cannot clear', () => {
    render(<FlagDayPanel {...BASE} flag={FLAG} canClear={false} />)
    expect(screen.queryByRole('button', { name: 'Clear flag' })).toBeNull()
  })
  it('a thrown clear shows fixed copy, a breadcrumb and one refresh', async () => {
    clearSaPayrollDayFlag.mockRejectedValue(new Error('boom'))
    render(<FlagDayPanel {...BASE} flag={FLAG} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear flag' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Clear failed — check your connection and try again.')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:clear-flag')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

// A second Clear / Flag while the refreshed page is in flight would act on the stale panel (clear a cleared flag, raise a second one): the controls stay
// locked until the page lands, which holds only when the refresh runs inside the panel's own transition.
describe('FlagDayPanel keeps its controls locked until the refreshed page lands', () => {
  it('Clear flag after an ok clear', async () => {
    clearSaPayrollDayFlag.mockResolvedValue({ ok: true })
    const gate = holdNextRefresh(refresh)
    render(<RefreshGate><FlagDayPanel {...BASE} flag={FLAG} /></RefreshGate>)
    fireEvent.click(screen.getByRole('button', { name: 'Clear flag' }))
    await gate.started()
    expect(screen.getByRole('button', { name: 'Clear flag' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear flag' })).toBeEnabled())
  })
  it('Flag this day after a stale refusal (the note is kept, so only the lock disables it)', async () => {
    flagSaPayrollDay.mockResolvedValue({ error: FLAG_ALREADY_OPEN })
    const gate = holdNextRefresh(refresh)
    render(<RefreshGate><FlagDayPanel {...BASE} /></RefreshGate>)
    fireEvent.change(screen.getByLabelText(/Note for the SA/), { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Flag this day' }))
    await gate.started()
    expect(screen.getByRole('button', { name: 'Flag this day' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Flag this day' })).toBeEnabled())
  })
})
})
