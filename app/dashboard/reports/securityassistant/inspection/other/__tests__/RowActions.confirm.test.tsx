import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const deleteOtherActivity = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('../actions', () => ({ deleteOtherActivity: (...a: unknown[]) => deleteOtherActivity(...a) }))

import RowActions from '../RowActions'


// Two rows, like the table: the delete must act on the clicked row only.
const renderRows = () => render(
  <div>
    <section aria-label="row a"><RowActions id="a" /></section>
    <section aria-label="row b"><RowActions id="b" /></section>
  </div>,
)
const openDeleteFor = (rowId: 'a' | 'b') => {
  renderRows()
  fireEvent.click(within(screen.getByRole('region', { name: `row ${rowId}` })).getByRole('button', { name: 'Delete' }))
}
const clickDeleteRowB = async () =>
  fireEvent.click(await within(screen.getByRole('region', { name: 'row b' })).findByRole('button', { name: 'Delete' }))

const deleteRowB = () => within(screen.getByRole('region', { name: 'row b' })).getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  deleteOtherActivity.mockResolvedValue({})
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('inspection/other RowActions delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('b')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this activity?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteOtherActivity).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteOtherActivity).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked row only, once, and toasts', async () => {
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Activity deleted'))
    expect(deleteOtherActivity).toHaveBeenCalledTimes(1)
    expect(deleteOtherActivity).toHaveBeenCalledWith('b')
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    deleteOtherActivity.mockReturnValue(slow.promise)
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteOtherActivity).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({})
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Activity deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } toasts it (no alert), closes, and a retry works', async () => {
    deleteOtherActivity.mockResolvedValueOnce({ error: 'Admin only.' })
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Admin only.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteRowB)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Activity deleted'))
    expect(deleteOtherActivity).toHaveBeenCalledTimes(2)
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed sentence stays', async () => {
    stubPing({ reachable: false })
    deleteOtherActivity.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    deleteOtherActivity.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'other-activity:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(deleteRowB)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Activity deleted'))
  })

  it('a signed-out rejection shows the signed-out note, closes, and does not re-read (a signed-out refresh would redirect to /login)', async () => {
    deleteOtherActivity.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    deleteOtherActivity.mockRejectedValueOnce('boom')
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
  })

  it('a NEXT_REDIRECT-digest rejection (signed out) is quiet: no toast', async () => {
    deleteOtherActivity.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteOtherActivity).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
