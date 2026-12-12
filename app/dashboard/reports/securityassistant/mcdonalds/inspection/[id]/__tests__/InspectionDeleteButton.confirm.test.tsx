import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const softDelete = vi.fn()
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({
  softDeleteInspections: (...a: unknown[]) => softDelete(...a),
}))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }))

import InspectionDeleteButton from '../InspectionDeleteButton'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const LIST = INSPECTION_LIST_PATH.mcdo
// First attempts open on a fresh render; retries use clickWhenEnabled(deleteTrigger) so the prior
// attempt's transition has settled (the trigger reads 'Deleting…' and is disabled until then).
const openDialog = async () => fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
const deleteTrigger = () => screen.getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDelete.mockResolvedValue({ ok: true, count: 1, skipped: 0 })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('McDonald\'s InspectionDeleteButton confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    render(<InspectionDeleteButton id="i1" label="Branch A" />)
    await openDialog()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this inspection (Branch A)?')
    expect(dlg).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
  })

  it('omits the label from the title when none is given', async () => {
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    expect(await dialog()).toHaveTextContent(/^Delete this inspection\?/)
  })

  it('Cancel runs nothing', async () => {
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDelete).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('Confirm deletes once on this id, toasts, then navigates to the list', async () => {
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
    expect(softDelete).toHaveBeenCalledTimes(1)
    expect(softDelete).toHaveBeenCalledWith(['i1'])
    expect(toast.success).toHaveBeenCalledWith('Inspection moved to Trash')
    expect(toast.success.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0])
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    // A deferred (not never-settling) promise: React entangles async transitions globally, so a
    // forever-pending one would leave isPending stuck for every later test in this file.
    const slow = deferred<unknown>()
    softDelete.mockReturnValue(slow.promise)
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(softDelete).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 1, skipped: 0 })
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
  })

  it('a returned { ok: false } toasts the error, closes, does not navigate, and a retry works', async () => {
    softDelete.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed: Not allowed'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(push).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
    expect(toast.success).toHaveBeenCalledWith('Inspection moved to Trash')
  })

  it('count 0 (no permission / already trashed) is an error, not a success', async () => {
    softDelete.mockResolvedValueOnce({ ok: true, count: 0, skipped: 1 })
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not have permission to delete this inspection.'))
    expect(toast.success).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed sentence stays', async () => {
    stubPing({ reachable: false })
    softDelete.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    softDelete.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'mcdo-inspection:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(push).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
  })

  it('a signed-out rejection shows the signed-out note, closes, and does not re-read (a signed-out refresh would redirect to /login)', async () => {
    softDelete.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDelete.mockRejectedValueOnce('boom')
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no navigation by us', async () => {
    softDelete.mockRejectedValueOnce(nextRedirect())
    render(<InspectionDeleteButton id="i1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDelete).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })
})
