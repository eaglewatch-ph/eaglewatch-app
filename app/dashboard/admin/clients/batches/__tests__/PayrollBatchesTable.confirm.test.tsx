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

const deletePayrollBatch = vi.fn()
const addPayrollBatch = vi.fn()
vi.mock('../payroll-actions', () => ({
  deletePayrollBatch: (...a: unknown[]) => deletePayrollBatch(...a),
  addPayrollBatch: (...a: unknown[]) => addPayrollBatch(...a),
  updatePayrollBatch: vi.fn(),
}))

import PayrollBatchesTable from '../PayrollBatchesTable'

const A = { id: 'a', batch_number: 1, start_day: 1, end_day: 15, receive_hours_day: 17, release_pay_day: 20, active: true, created_at: '2026-01-01' }
const B = { id: 'b', batch_number: 2, start_day: 16, end_day: 31, receive_hours_day: 3, release_pay_day: 8, active: true, created_at: '2026-01-01' }

const renderTable = () => render(<PayrollBatchesTable initialData={[A, B]} />)
// While the dialog is open the page behind it is aria-hidden, so look the trigger up with hidden:true.
// The row is identified by its first cell (the batch number), which is unique.
const deleteTriggerFor = (batchNo: string) => () => {
  const row = Array.from(document.querySelectorAll('tbody tr')).find((r) => r.firstElementChild?.textContent === batchNo)
  if (!row) throw new Error(`no row for batch ${batchNo}`)
  return within(row as HTMLElement).getByRole('button', { name: /delete/i, hidden: true })
}
const rowByNo = (no: string) => Array.from(document.querySelectorAll('tbody tr')).find((r) => r.firstElementChild?.textContent === no)
const openDeleteFor = (rowText: string) => { renderTable(); fireEvent.click(deleteTriggerFor(rowText)()) }

let reload: ReturnType<typeof vi.fn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  deletePayrollBatch.mockResolvedValue(undefined)
  window.confirm = vi.fn(() => true)
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PayrollBatchesTable delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('2')
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Delete this payroll batch\?$/)
    expect(await dialogBtn('Delete')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deletePayrollBatch).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the row', async () => {
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deletePayrollBatch).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('16')).toBeInTheDocument()
  })

  it('Confirm deletes ONLY the clicked row, removes it locally, toasts, and does not reload the page', async () => {
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch deleted'))
    expect(deletePayrollBatch).toHaveBeenCalledTimes(1)
    expect(deletePayrollBatch).toHaveBeenCalledWith('b')
    expect(screen.queryByText('16')).toBeNull()
    expect(screen.getByText('15')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(reload).not.toHaveBeenCalled()
  })

  it('after cancelling row 1 and opening row 2, Confirm deletes only row 2', async () => {
    renderTable()
    fireEvent.click(deleteTriggerFor('1')())
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(deleteTriggerFor('2')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deletePayrollBatch).toHaveBeenCalledWith('b'))
    expect(deletePayrollBatch).toHaveBeenCalledTimes(1)
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<undefined>()
    deletePayrollBatch.mockReturnValue(slow.promise)
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deletePayrollBatch).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a rejected call toasts the message, keeps the inline error, closes, keeps the row, and a retry works', async () => {
    deletePayrollBatch.mockRejectedValueOnce(new Error('Batch is locked'))
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    // the caught text never reaches the user; the rejection is recorded and the table re-read once
    expect(screen.queryByText(/Batch is locked/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'admin-clients:delete-payroll-batch')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(screen.getByText('16')).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTriggerFor('2'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch deleted'))
    expect(deletePayrollBatch).toHaveBeenCalledTimes(2)
    // a fresh attempt clears the stale inline error
    expect(screen.queryByText(DELETE_REJECTED)).toBeNull()
  })

  it('a rejected delete with the server unreachable: no refresh, the connection toast is shown, the failure text and the row stay', async () => {
    ping.setReachable(false)
    deletePayrollBatch.mockRejectedValueOnce(new Error('network'))
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(rowByNo('2')).toBeTruthy()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deletePayrollBatch.mockRejectedValueOnce(new Error(''))
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  // Recovery: the table keeps its own copy of the rows (state-from-props), and a REJECTED delete removes nothing
  // locally. Three outcomes, each asserting the DISPLAYED rows.
  async function rejectDeleteOfRow() {
    deletePayrollBatch.mockRejectedValueOnce(new Error('network'))
    const view = render(<PayrollBatchesTable initialData={[A, B]} />)
    fireEvent.click(deleteTriggerFor('2')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    return view
  }

  it('recovery 1 — committed but rejected: the fresh rows lack the row, so it disappears', async () => {
    const view = await rejectDeleteOfRow()
    expect(rowByNo('2')).toBeTruthy() // not removed optimistically
    view.rerender(<PayrollBatchesTable initialData={[A]} />) // router.refresh() lands: the delete had landed
    await waitFor(() => expect(rowByNo('2')).toBeFalsy())
    expect(rowByNo('1')).toBeTruthy()
  })

  it('recovery 2 — NOT committed: the fresh rows still have the row, so it stays', async () => {
    const view = await rejectDeleteOfRow()
    view.rerender(<PayrollBatchesTable initialData={[A, B]} />) // the read lands unchanged
    expect(rowByNo('2')).toBeTruthy()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('recovery 3 — the re-read never lands: both rows stay, with the "may already be deleted" sentence', async () => {
    await rejectDeleteOfRow()
    expect(rowByNo('2')).toBeTruthy()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    deletePayrollBatch.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deletePayrollBatch).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('16')).toBeInTheDocument()
  })

  it('deleting the row open in the edit form closes the form, so "+ Add Payroll Batch" is available again', async () => {
    renderTable()
    // open the edit form on batch 2, then delete that same batch
    const row2 = Array.from(document.querySelectorAll('tbody tr')).find((r) => r.firstElementChild?.textContent === '2')!
    fireEvent.click(within(row2 as HTMLElement).getByRole('button', { name: /edit/i }))
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ Add Payroll Batch' })).toBeNull()
    fireEvent.click(deleteTriggerFor('2')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
    expect(screen.getByRole('button', { name: '+ Add Payroll Batch' })).toBeInTheDocument()
  })

  it('the dialog has its own transition: a pending add-form save does not open it already "Deleting…"', async () => {
    const slowAdd = deferred<undefined>()
    addPayrollBatch.mockReturnValue(slowAdd.promise)
    renderTable()
    fireEvent.click(screen.getByRole('button', { name: '+ Add Payroll Batch' }))
    const form = screen.getByRole('button', { name: 'Add Payroll Batch' }).closest('form')!
    fireEvent.submit(form)
    await waitFor(() => expect(addPayrollBatch).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Payroll Batch' })).toBeDisabled())
    fireEvent.click(deleteTriggerFor('2')())
    const confirm = await dialogBtn('Delete')
    expect(confirm).toBeEnabled()
    expect(await dialogBtn('Cancel')).toBeEnabled()
    slowAdd.resolve(undefined)
  })
})
