import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const routerRefresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'

const deletePayrollPeriod = vi.fn()
const addPayrollPeriod = vi.fn()
vi.mock('../actions', () => ({
  deletePayrollPeriod: (...a: unknown[]) => deletePayrollPeriod(...a),
  addPayrollPeriod: (...a: unknown[]) => addPayrollPeriod(...a),
  updatePayrollPeriod: vi.fn(),
  closePayrollPeriod: vi.fn(),
  reopenPayrollPeriod: vi.fn(),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import PayrollPeriodsTable from '../PayrollPeriodsTable'

const batch = { id: 'batch-1', batch_number: 1, start_day: 1, end_day: 15, receive_hours_day: 17, release_pay_day: 20, active: true, created_at: '2026-01-01' }
const P1 = { id: 'p1', period_code: '0126', start_date: '2026-01-01', end_date: '2026-01-15', batch_id: 'batch-1', dmc_submission_date: null, payroll_release_date: null, status: 'open' as const, created_at: '2026-01-01' }
const P2 = { id: 'p2', period_code: '0226', start_date: '2026-02-01', end_date: '2026-02-15', batch_id: 'batch-1', dmc_submission_date: null, payroll_release_date: null, status: 'open' as const, created_at: '2026-01-01' }

const renderTable = () => render(<PayrollPeriodsTable initialData={[P1, P2]} batches={[batch]} />)
// While the dialog is open the page behind it is aria-hidden, so look the trigger up with hidden:true.
const deleteTriggerFor = (code: string) => () => {
  const row = screen.getByText(code, { selector: 'td', exact: true, ignore: 'option' }).closest('tr')!
  return within(row).getByRole('button', { name: 'Delete', hidden: true })
}
const openDeleteFor = (code: string) => { renderTable(); fireEvent.click(deleteTriggerFor(code)()) }

let reload: ReturnType<typeof vi.fn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  deletePayrollPeriod.mockResolvedValue(undefined)
  window.confirm = vi.fn(() => true)
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PayrollPeriodsTable delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('0226')
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Delete this payroll period\?$/)
    expect(dlg).toHaveTextContent('Any SA payroll DMCs filed under this period, and their cell edits, are deleted with it. This cannot be undone.')
    expect(await dialogBtn('Delete')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deletePayrollPeriod).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and closes the dialog', async () => {
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deletePayrollPeriod).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    // (the period list is server-rendered from props, so "the row is kept" cannot be observed here)
  })

  it('Confirm deletes ONLY the clicked period, toasts, and does not reload the page', async () => {
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period deleted'))
    expect(deletePayrollPeriod).toHaveBeenCalledTimes(1)
    expect(deletePayrollPeriod).toHaveBeenCalledWith('p2')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reload).not.toHaveBeenCalled()
  })

  it('after cancelling period 1 and opening period 2, Confirm deletes only period 2', async () => {
    renderTable()
    fireEvent.click(deleteTriggerFor('0126')())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(deleteTriggerFor('0226')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deletePayrollPeriod).toHaveBeenCalledWith('p2'))
    expect(deletePayrollPeriod).toHaveBeenCalledTimes(1)
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<undefined>()
    deletePayrollPeriod.mockReturnValue(slow.promise)
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deletePayrollPeriod).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a rejected call toasts the message, keeps the inline error, closes, and a retry works', async () => {
    deletePayrollPeriod.mockRejectedValueOnce(new Error('Could not delete this payroll period'))
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    // the caught text never reaches the user; the rejection is recorded and the table re-read once
    expect(screen.queryByText(/Could not delete this payroll period/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'payroll-periods:delete')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTriggerFor('0226'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period deleted'))
    expect(deletePayrollPeriod).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(DELETE_REJECTED)).toBeNull()
  })

  it('a rejected delete with the server unreachable: no refresh, the connection toast is shown, the dialog closes and the fixed sentence stays', async () => {
    ping.setReachable(false)
    deletePayrollPeriod.mockRejectedValueOnce(new Error('network'))
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deletePayrollPeriod.mockRejectedValueOnce(new Error(''))
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  it('a production-redacted rejection (digest) gets the maybe-deleted sentence, never the redacted boilerplate, and re-reads once', async () => {
    deletePayrollPeriod.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '555' }))
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Server Components render'))
    expect(screen.queryByText(/Server Components render/)).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    deletePayrollPeriod.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('0226')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deletePayrollPeriod).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('deleting the row open in the edit form closes the form, so "+ Add Payroll Period" is available again', async () => {
    const { rerender } = renderTable()
    // the server re-renders the list without the deleted period (revalidatePath inside the action)
    deletePayrollPeriod.mockImplementationOnce(async () => {
      rerender(<PayrollPeriodsTable initialData={[P1]} batches={[batch]} />)
    })
    fireEvent.click(within(screen.getByText('0226', { selector: 'td', exact: true, ignore: 'option' }).closest('tr')!).getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ Add Payroll Period' })).toBeNull()
    fireEvent.click(deleteTriggerFor('0226')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll period deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
    expect(screen.getByRole('button', { name: '+ Add Payroll Period' })).toBeInTheDocument()
  })

  it('the dialog has its own transition: a pending add-form save does not open it already "Deleting…"', async () => {
    const slowAdd = deferred<undefined>()
    addPayrollPeriod.mockReturnValue(slowAdd.promise)
    renderTable()
    fireEvent.click(screen.getByRole('button', { name: '+ Add Payroll Period' }))
    fireEvent.submit(screen.getByRole('button', { name: 'Add Period' }).closest('form')!)
    await waitFor(() => expect(addPayrollPeriod).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Period' })).toBeDisabled())
    fireEvent.click(deleteTriggerFor('0226')())
    expect(await dialogBtn('Delete')).toBeEnabled()
    expect(await dialogBtn('Cancel')).toBeEnabled()
    slowAdd.resolve(undefined)
  })
})
