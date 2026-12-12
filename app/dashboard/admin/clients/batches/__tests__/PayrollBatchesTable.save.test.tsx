import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { deferred, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const routerRefresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const SAVE_REJECTED = 'Save failed — check your connection and try again. It may already be saved.'

const addPayrollBatch = vi.fn()
const updatePayrollBatch = vi.fn()
vi.mock('../payroll-actions', () => ({
  addPayrollBatch: (...a: unknown[]) => addPayrollBatch(...a),
  updatePayrollBatch: (...a: unknown[]) => updatePayrollBatch(...a),
  deletePayrollBatch: vi.fn(),
}))

import PayrollBatchesTable from '../PayrollBatchesTable'

const A = { id: 'a', batch_number: 1, start_day: 1, end_day: 15, receive_hours_day: 17, release_pay_day: 20, active: true, created_at: '2026-01-01' }
const B = { id: 'b', batch_number: 2, start_day: 16, end_day: 31, receive_hours_day: 2, release_pay_day: 5, active: true, created_at: '2026-01-01' }
const C = { id: 'c', batch_number: 3, start_day: 5, end_day: 20, receive_hours_day: 22, release_pay_day: 25, active: true, created_at: '2026-01-01' }

const input = (name: string) => document.querySelector(`input[name="${name}"]`) as HTMLInputElement
const rowFor = (batchNo: string) =>
  Array.from(document.querySelectorAll('tbody tr')).find((r) => r.firstElementChild?.textContent === batchNo) as HTMLElement | undefined
const fill = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
const openAdd = (initial = [A, B]) => {
  const view = render(<PayrollBatchesTable initialData={initial} />)
  fireEvent.click(screen.getByRole('button', { name: '+ Add Payroll Batch' }))
  return view
}
const submitAdd = () => fireEvent.submit(screen.getByRole('button', { name: 'Add Payroll Batch' }).closest('form')!)
const openEdit = (batchNo: string) => {
  const view = render(<PayrollBatchesTable initialData={[A, B]} />)
  fireEvent.click(within(rowFor(batchNo)!).getByRole('button', { name: /edit/i }))
  return view
}
const submitEdit = () => fireEvent.submit(screen.getByRole('button', { name: 'Save Changes' }).closest('form')!)

let reload: ReturnType<typeof vi.fn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  addPayrollBatch.mockResolvedValue(undefined)
  updatePayrollBatch.mockResolvedValue(undefined)
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PayrollBatchesTable add / edit', () => {
  it('add success: sends the form, closes it, toasts, never reloads, and shows the new row once the page data revalidates', async () => {
    const slow = deferred<undefined>()
    addPayrollBatch.mockReturnValue(slow.promise)
    const view = openAdd()
    fill('batch_number', '3'); fill('start_day', '5'); fill('end_day', '20')
    submitAdd()
    await waitFor(() => expect(addPayrollBatch).toHaveBeenCalledTimes(1))
    // Production order: the action's response carries the revalidated route, and the router applies it BEFORE the
    // action promise resolves to the caller — so the new props arrive while our save is still in flight.
    view.rerender(<PayrollBatchesTable initialData={[A, B, C]} />)
    // waitFor is load tolerance only (rerender() is synchronous under act)
    await waitFor(() => expect(rowFor('3')).toBeTruthy())
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch added'))
    const fd = addPayrollBatch.mock.calls[0][0] as FormData
    expect(fd.get('batch_number')).toBe('3')
    expect(fd.get('start_day')).toBe('5')
    expect(fd.get('end_day')).toBe('20')
    expect(screen.queryByRole('button', { name: 'Add Payroll Batch' })).toBeNull()
    expect(screen.getByRole('button', { name: '+ Add Payroll Batch' })).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
    // the adopted row survives the save settling
    expect(rowFor('3')).toBeTruthy()
  })

  it('edit success: sends the id + form, closes it, toasts, never reloads, and shows the changed row once the page data revalidates', async () => {
    const slow = deferred<undefined>()
    updatePayrollBatch.mockReturnValue(slow.promise)
    const view = openEdit('2')
    fill('end_day', '30')
    submitEdit()
    await waitFor(() => expect(updatePayrollBatch).toHaveBeenCalledTimes(1))
    // Production order: the action's response carries the revalidated route, and the router applies it BEFORE the
    // action promise resolves to the caller — so the new props arrive while our save is still in flight.
    view.rerender(<PayrollBatchesTable initialData={[A, { ...B, end_day: 30 }]} />)
    // waitFor is load tolerance only (rerender() is synchronous under act)
    await waitFor(() => expect(within(rowFor('2')!).getByText('30')).toBeInTheDocument())
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch saved'))
    expect(updatePayrollBatch).toHaveBeenCalledTimes(1)
    expect(updatePayrollBatch.mock.calls[0][0]).toBe('b')
    expect((updatePayrollBatch.mock.calls[0][1] as FormData).get('end_day')).toBe('30')
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
    expect(reload).not.toHaveBeenCalled()
    expect(within(rowFor('2')!).getByText('30')).toBeInTheDocument()
    expect(within(rowFor('2')!).queryByText('31')).toBeNull()
  })

  it('add error: keeps the form open WITH what was typed, shows the error inline and as a toast, does not reload', async () => {
    addPayrollBatch.mockRejectedValueOnce(new Error('End day must be between 1 and 31'))
    openAdd()
    fill('batch_number', '3'); fill('start_day', '5'); fill('end_day', '99')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.getByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    // the caught text never reaches the user; the rejection is recorded and the table re-read once
    expect(screen.queryByText(/End day must be between/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'admin-clients:save-payroll-batch')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Add Payroll Batch' })).toBeInTheDocument()
    expect(input('batch_number').value).toBe('3')
    expect(input('end_day').value).toBe('99')
    expect(toast.success).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

it('a rejected save with the server unreachable: no refresh, the connection toast is shown, the failure text and the typed values stay', async () => {
    ping.setReachable(false)
    addPayrollBatch.mockRejectedValueOnce(new Error('network'))
    openAdd()
    fill('batch_number', '3'); fill('start_day', '5'); fill('end_day', '20')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add Payroll Batch' })).toBeInTheDocument()
    expect(input('batch_number').value).toBe('3')
    expect(input('end_day').value).toBe('20')
  })

  it('edit error: keeps the edit form open with the typed value and shows the error', async () => {
    updatePayrollBatch.mockRejectedValueOnce(new Error('Batch number is required'))
    openEdit('2')
    fill('end_day', '25')
    submitEdit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument()
    expect(input('end_day').value).toBe('25')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a production-redacted rejection (digest, boilerplate message) gets the maybe-saved sentence, not the boilerplate, and re-reads once', async () => {
    addPayrollBatch.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '1234567890' }))
    openAdd()
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
    expect(screen.queryByText(/Server Components render/)).toBeNull()
    // a redacted throw may have come after the write: same sentence and ONE authoritative re-read as any rejection
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Add Payroll Batch' })).toBeInTheDocument()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    addPayrollBatch.mockRejectedValueOnce(new Error(''))
    openAdd()
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SAVE_REJECTED))
  })

  it('a signed-out rejection shows the signed-out note (not the maybe-saved sentence), keeps the typed form and does not re-read the page', async () => {
    addPayrollBatch.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    openAdd()
    fill('batch_number', '3'); fill('start_day', '5'); fill('end_day', '20')
    submitAdd()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(screen.getByText(SIGNED_OUT_NOTE, { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
    await settleProbes()
    // a signed-out page GET would be redirected to /login and lose the form
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(input('batch_number').value).toBe('3')
    expect(input('end_day').value).toBe('20')
  })

  it('a NEXT_REDIRECT rejection toasts nothing and shows no error', async () => {
    addPayrollBatch.mockRejectedValueOnce(nextRedirect())
    openAdd()
    submitAdd()
    await waitFor(() => expect(addPayrollBatch).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Payroll Batch' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(document.querySelector('.text-red-600')).toBeNull()
  })

  it('stays open and disabled while the save is in flight, then closes when it settles', async () => {
    const slow = deferred<undefined>()
    addPayrollBatch.mockReturnValue(slow.promise)
    openAdd()
    submitAdd()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Payroll Batch' })).toBeDisabled())
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Payroll batch added'))
    expect(screen.queryByRole('button', { name: 'Add Payroll Batch' })).toBeNull()
  })

  it('switching the edit form from one row to another shows the second row\'s values', () => {
    openEdit('1')
    expect(input('end_day').value).toBe('15')
    fireEvent.click(within(rowFor('2')!).getByRole('button', { name: /edit/i }))
    expect(input('end_day').value).toBe('31')
  })
})
