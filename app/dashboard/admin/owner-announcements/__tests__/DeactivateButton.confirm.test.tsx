import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deactivate = vi.fn()
vi.mock('@/lib/dashboard/actions/owner-announcement', () => ({
  deactivateOwnerAnnouncement: (...a: unknown[]) => deactivate(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

import DeactivateButton from '../DeactivateButton'

const trigger = () => screen.getByRole('button', { name: 'Mark inactive' })
const openDialog = async () => fireEvent.click(await screen.findByRole('button', { name: 'Mark inactive' }))

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  deactivate.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DeactivateButton confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    render(<DeactivateButton id="a1" />)
    await openDialog()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Mark this announcement inactive?')
    expect(dlg).toHaveTextContent('It will stop showing as the dashboard banner immediately.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deactivate).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deactivate).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm deactivates this row only and toasts; the revalidation inside the action is the repaint, so no refresh on top of it (h21)', async () => {
    render(<><DeactivateButton id="a1" /><DeactivateButton id="a2" /></>)
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark inactive' })[1])
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Announcement marked inactive'))
    expect(deactivate).toHaveBeenCalledTimes(1)
    expect(deactivate).toHaveBeenCalledWith('a2')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    deactivate.mockReturnValue(slow.promise)
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    const pending = await dialogBtn('Deactivating…')
    expect(pending).toBeDisabled()
    expect(within(await dialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(deactivate).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Announcement marked inactive'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // the revalidation inside the action is the repaint (h21)
  })

  it('a returned { error } toasts it, keeps the inline error, closes, does not refresh, and a retry works', async () => {
    deactivate.mockResolvedValueOnce({ error: 'You must be a super_admin to deactivate announcements.' })
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You must be a super_admin to deactivate announcements.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('You must be a super_admin to deactivate announcements.')).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger)
    // opening a fresh dialog clears the stale inline error
    expect(screen.queryByText('You must be a super_admin to deactivate announcements.')).toBeNull()
    await clickWhenEnabled(confirmBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Announcement marked inactive'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // an ok result: the action revalidated, nothing is owed (no earlier rejection)
  })

  it('a rejected call toasts fixed wording (never the exception text), re-reads the page once, closes, and a retry works', async () => {
    deactivate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Mark inactive failed — check your connection and try again. It may already be inactive.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action') // rule S: never the exception's own text
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the update may have landed before the connection dropped
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Announcement marked inactive'))
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast shows, the fixed text stays', async () => {
    const msg = 'Mark inactive failed — check your connection and try again. It may already be inactive.'
    ping.setReachable(false)
    deactivate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(msg)).toBeInTheDocument()
  })

  it('a returned { error } after an unreachable rejection still runs the refresh the rejected call left owed', async () => {
    ping.setReachable(false)
    deactivate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    deactivate.mockResolvedValueOnce({ error: 'You must be a super_admin to deactivate announcements.' })
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You must be a super_admin to deactivate announcements.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    deactivate.mockRejectedValueOnce('boom')
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Mark inactive failed — check your connection and try again. It may already be inactive.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no refresh', async () => {
    deactivate.mockRejectedValueOnce(nextRedirect())
    render(<DeactivateButton id="a1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(deactivate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
