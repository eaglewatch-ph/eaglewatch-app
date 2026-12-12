import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, UNSAVED_EDITS_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const routerRefresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const SAVE_REJECTED = 'Save failed — check your connection and try again. It may already be saved.'
const STATUS_REJECTED = 'Status change failed — check your connection and try again. It may already be applied.'

const addPayrollPeriod = vi.fn()
const updatePayrollPeriod = vi.fn()
const closePayrollPeriod = vi.fn()
const reopenPayrollPeriod = vi.fn()
vi.mock('../actions', () => ({
  addPayrollPeriod: (...a: unknown[]) => addPayrollPeriod(...a),
  updatePayrollPeriod: (...a: unknown[]) => updatePayrollPeriod(...a),
  closePayrollPeriod: (...a: unknown[]) => closePayrollPeriod(...a),
  reopenPayrollPeriod: (...a: unknown[]) => reopenPayrollPeriod(...a),
  deletePayrollPeriod: vi.fn(),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import PayrollPeriodsTable from '../PayrollPeriodsTable'

const batch = { id: 'batch-1', batch_number: 1, start_day: 1, end_day: 15, receive_hours_day: 17, release_pay_day: 20, active: true, created_at: '2026-01-01' }
const P1 = { id: 'p1', period_code: '0126', start_date: '2026-01-01', end_date: '2026-01-15', batch_id: 'batch-1', dmc_submission_date: null, payroll_release_date: null, status: 'open' as const, created_at: '2026-01-01' }
const P2 = { id: 'p2', period_code: '0226', start_date: '2026-02-01', end_date: '2026-02-15', batch_id: 'batch-1', dmc_submission_date: null, payroll_release_date: null, status: 'open' as const, created_at: '2026-01-01' }
const P3 = { ...P2, id: 'p3', period_code: '0326', start_date: '2026-03-01', end_date: '2026-03-15' }

const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement
const fill = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })
const rowFor = (code: string) => screen.getByText(code, { selector: 'td', exact: true, ignore: 'option' }).closest('tr')!
const renderTable = (data = [P1, P2]) => render(<PayrollPeriodsTable initialData={data} batches={[batch]} />)
const openAdd = () => {
  const view = renderTable()
  fireEvent.click(screen.getByRole('button', { name: '+ Add Payroll Period' }))
  return view
}
const submitAdd = () => fireEvent.submit(screen.getByRole('button', { name: 'Add Period' }).closest('form')!)
const openEdit = (code: string) => {
  const view = renderTable()
  fireEvent.click(within(rowFor(code)).getByRole('button', { name: 'Edit' }))
  return view
}
const submitEdit = () => fireEvent.submit(screen.getByRole('button', { name: 'Save Changes' }).closest('form')!)

let reload: ReturnType<typeof vi.fn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  for (const m of [addPayrollPeriod, updatePayrollPeriod, closePayrollPeriod, reopenPayrollPeriod]) m.mockResolvedValue(undefined)
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PayrollPeriodsTable add / edit', () => {
  it('add success: sends the form, closes it, toasts, never reloads, and lists the new row once the page data revalidates', async () => {
    const slow = deferred<undefined>()
    addPayrollPeriod.mockReturnValue(slow.promise)
    const view = openAdd()
    fill('period_code', '0326'); fill('start_date', '2026-03-01'); fill('end_date', '2026-03-15'); fill('batch_id', 'batch-1')
    submitAdd()
    await waitFor(() => expect(addPayrollPeriod).toHaveBeenCalledTimes(1))
    // Production order: the action's response carries the revalidated route, and the router applies it BEFORE the
    // action promise resolves to the caller — so the new props arrive while our save is still in flight.
    view.rerender(<PayrollPeriodsTable initialData={[P1, P2, P3]} batches={[batch]} />)
    // waitFor is load tolerance only (rerender() is synchronous under act)
    await waitFor(() => expect(rowFor('0326')).toBeTruthy())
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period added'))
    const fd = addPayrollPeriod.mock.calls[0][0] as FormData
    expect(fd.get('period_code')).toBe('0326')
    expect(fd.get('batch_id')).toBe('batch-1')
    expect(screen.queryByRole('button', { name: 'Add Period' })).toBeNull()
    expect(screen.getByRole('button', { name: '+ Add Payroll Period' })).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
    expect(rowFor('0326')).toBeTruthy() // this table reads its props directly: the row survives the save settling
  })

  it('edit success: sends the id + form, closes it, toasts, never reloads', async () => {
    openEdit('0226')
    fill('end_date', '2026-02-20')
    submitEdit()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period saved'))
    expect(updatePayrollPeriod).toHaveBeenCalledTimes(1)
    expect(updatePayrollPeriod.mock.calls[0][0]).toBe('p2')
    expect((updatePayrollPeriod.mock.calls[0][1] as FormData).get('end_date')).toBe('2026-02-20')
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  it('add error: keeps the form open WITH what was typed, shows the error inline and as a toast, does not reload', async () => {
    addPayrollPeriod.mockRejectedValueOnce(new Error('Batch, period code, start date, and end date are required'))
    openAdd()
    fill('period_code', '0326'); fill('start_date', '2026-03-01'); fill('end_date', '2026-03-15'); fill('batch_id', 'batch-1')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.getByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    // the caught text never reaches the user; the rejection is recorded and the table re-read once
    expect(screen.queryByText(/period code, start date/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'payroll-periods:save')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Add Period' })).toBeInTheDocument()
    expect(field('period_code').value).toBe('0326')
    expect(field('start_date').value).toBe('2026-03-01')
    expect(toast.success).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a REJECTED save with the server unreachable: no refresh, the unsaved-edits connection toast is shown, the fixed sentence and the typed form stay; a later ok save clears it', async () => {
    ping.setReachable(false)
    addPayrollPeriod.mockRejectedValueOnce(new Error('network'))
    openAdd()
    fill('period_code', '0326'); fill('start_date', '2026-03-01'); fill('end_date', '2026-03-15'); fill('batch_id', 'batch-1')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(field('period_code').value).toBe('0326')
    // the server is back and the save goes through: it revalidated the page, so the owed refresh is covered and the toast is dismissed
    ping.setReachable(true)
    submitAdd()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period added'))
    expect(toast.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
  })

  it('edit error: keeps the edit form open with the typed value and shows the error', async () => {
    updatePayrollPeriod.mockRejectedValueOnce(new Error('Read-only access'))
    openEdit('0226')
    fill('end_date', '2026-02-20')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument()
    expect(field('end_date').value).toBe('2026-02-20')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a production-redacted rejection gets the maybe-saved sentence, not the boilerplate, and re-reads once', async () => {
    updatePayrollPeriod.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '1234567890' }))
    openEdit('0226')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.queryByText(/Server Components render/)).toBeNull()
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    updatePayrollPeriod.mockRejectedValueOnce(new Error(''))
    openEdit('0226')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and shows no error', async () => {
    updatePayrollPeriod.mockRejectedValueOnce(nextRedirect())
    openEdit('0226')
    submitEdit()
    await waitFor(() => expect(updatePayrollPeriod).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(document.querySelector('.text-red-600.bg-red-50')).toBeNull()
  })

  it('switching the edit form from one period to another shows the second period\'s values', () => {
    openEdit('0126')
    expect(field('end_date').value).toBe('2026-01-15')
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Edit' }))
    expect(field('end_date').value).toBe('2026-02-15')
  })

  // Failure caught (PR #3294 R7-B2, R8-S1): clicking Edit again on the row already being edited re-read the row's CURRENT code after someone else renamed it,
  // so the form sent the new code as "the code it was opened with" and the server's lost-race guard passed over a code the editor never saw.
  it('Edit clicked again on the open row keeps the code the form was opened with, even after the row was renamed in props', async () => {
    const view = openEdit('0226')
    view.rerender(<PayrollPeriodsTable initialData={[P1, { ...P2, period_code: '0226X' }]} batches={[batch]} />)
    fireEvent.click(within(rowFor('0226X')).getByRole('button', { name: 'Edit' }))
    submitEdit()
    await waitFor(() => expect(updatePayrollPeriod).toHaveBeenCalledTimes(1))
    expect((updatePayrollPeriod.mock.calls[0][1] as FormData).get('original_period_code')).toBe('0226')
  })

  // Failure caught (PR #3294 R9-S1): the form's own "unchanged code" check went back to comparing only the raw input, so a date-only edit of a legacy
  // period (a code that breaks the shape rule) with a stray trailing space in the code box was refused on the shape message before the server was called.
  it('a legacy period code with a stray trailing space still saves a date-only edit through the form', async () => {
    const legacy = { ...P2, id: 'p-legacy', period_code: '2026.09B' }
    renderTable([P1, legacy])
    fireEvent.click(within(rowFor('2026.09B')).getByRole('button', { name: 'Edit' }))
    fill('period_code', '2026.09B ')
    fill('end_date', '2026-02-20')
    submitEdit()
    await waitFor(() => expect(updatePayrollPeriod).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
    expect(updatePayrollPeriod.mock.calls[0][0]).toBe('p-legacy')
    const fd = updatePayrollPeriod.mock.calls[0][1] as FormData
    expect(fd.get('end_date')).toBe('2026-02-20')
    expect(fd.get('original_period_code')).toBe('2026.09B')
  })
})

describe('PayrollPeriodsTable close / reopen', () => {
  it('Close: calls closePayrollPeriod for that row, toasts, and never reloads', async () => {
    renderTable()
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period closed'))
    expect(closePayrollPeriod).toHaveBeenCalledTimes(1)
    expect(closePayrollPeriod).toHaveBeenCalledWith('p2')
    expect(reopenPayrollPeriod).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('Reopen: calls reopenPayrollPeriod for a closed row, toasts, and never reloads', async () => {
    render(<PayrollPeriodsTable initialData={[P1, { ...P2, status: 'closed' as const }]} batches={[batch]} />)
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Reopen' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period reopened'))
    expect(reopenPayrollPeriod).toHaveBeenCalledWith('p2')
    expect(closePayrollPeriod).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('Close error: shows the error inline and as a toast, no success toast, no reload', async () => {
    closePayrollPeriod.mockRejectedValueOnce(new Error('Could not close this payroll period. Reload and try again.'))
    renderTable()
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(STATUS_REJECTED))
    expect(screen.getByText(STATUS_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByText(/Could not close this payroll period/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'payroll-periods:toggle-status')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a production-redacted rejection on Reopen gets the maybe-applied sentence and re-reads once', async () => {
    reopenPayrollPeriod.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '987' }))
    render(<PayrollPeriodsTable initialData={[{ ...P2, status: 'closed' as const }]} batches={[batch]} />)
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Reopen' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(STATUS_REJECTED))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED status change with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays', async () => {
    ping.setReachable(false)
    closePayrollPeriod.mockRejectedValueOnce(new Error('network'))
    renderTable()
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(STATUS_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(STATUS_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection on Close toasts nothing', async () => {
    closePayrollPeriod.mockRejectedValueOnce(nextRedirect())
    renderTable()
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(closePayrollPeriod).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(rowFor('0226')).getByRole('button', { name: 'Close' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('while a status change is in flight the Close/Reopen buttons are disabled, so a double click cannot fire it twice', async () => {
    const slow = deferred<undefined>()
    closePayrollPeriod.mockReturnValue(slow.promise)
    renderTable()
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(within(rowFor('0226')).getByRole('button', { name: 'Close' })).toBeDisabled())
    fireEvent.click(within(rowFor('0226')).getByRole('button', { name: 'Close' }))
    expect(closePayrollPeriod).toHaveBeenCalledTimes(1)
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period closed'))
  })
})
