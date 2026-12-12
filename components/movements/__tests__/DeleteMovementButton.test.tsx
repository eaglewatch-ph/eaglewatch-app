import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

// One render per click. The refresh branch (no redirectTo) calls deleteMovementReport with no
// option and repaints with router.refresh(). The redirect branch passes { revalidate: true } so
// the action itself keeps Back/Forward fresh on Next 16, and its push is the only router call.
// Never both, and neither on error.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))

const del = vi.hoisted(() => ({ deleteMovementReport: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  deleteMovementReport: del.deleteMovementReport,
}))

import DeleteMovementButton from '../DeleteMovementButton'

const alertSpy = vi.fn()
let ping: ReturnType<typeof stubPing>

beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  refresh.mockReset()
  push.mockReset()
  alertSpy.mockReset()
  del.deleteMovementReport.mockReset().mockResolvedValue({ ok: true })
  // A leftover native call must be caught, not silently approved.
  vi.stubGlobal('confirm', vi.fn(() => true))
  vi.stubGlobal('alert', alertSpy)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

const trigger = () => screen.getByRole('button', { name: /^(Delete|Deleting…)$/ }) as HTMLButtonElement
const openDialog = () => fireEvent.click(trigger())
// Click Delete, confirm in the dialog, and wait for the action to settle (trigger usable again).
async function clickDelete() {
  openDialog()
  fireEvent.click(await dialogBtn('Delete'))
  await waitFor(() => expect(del.deleteMovementReport).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  await waitFor(() => expect(trigger().disabled).toBe(false))
}

describe('DeleteMovementButton', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    render(<DeleteMovementButton id="m1" isSuperAdmin movementLabel="Vacation Leave" guardName="Juan Dela Cruz" />)
    openDialog()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this Vacation Leave for Juan Dela Cruz?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(del.deleteMovementReport).not.toHaveBeenCalled()
  })

  it('names a bare movement when no label or guard is given', async () => {
    render(<DeleteMovementButton id="m1" isSuperAdmin />)
    openDialog()
    expect(await dialog()).toHaveTextContent('Delete this movement?')
  })

  it('Cancel runs nothing, pushes nothing, refreshes nothing', async () => {
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    openDialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(del.deleteMovementReport).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('ok + redirectTo: opts in to the action revalidate, toasts, pushes once, never refreshes', async () => {
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    await clickDelete()
    expect(del.deleteMovementReport).toHaveBeenCalledWith('m1', { revalidate: true })
    expect(toast.success).toHaveBeenCalledWith('Movement report deleted')
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith('/list')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('ok without redirectTo: no revalidate option (one render), toasts, refreshes once, never pushes', async () => {
    render(<DeleteMovementButton id="m1" isSuperAdmin />)
    await clickDelete()
    expect(del.deleteMovementReport).toHaveBeenCalledWith('m1')
    expect(toast.success).toHaveBeenCalledWith('Movement report deleted')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('returned error: error toast (no alert), neither pushes nor refreshes, dialog closes', async () => {
    del.deleteMovementReport.mockResolvedValue({ ok: false, error: 'Denied' })
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    await clickDelete()
    expect(toast.error).toHaveBeenCalledWith('Delete failed: Denied')
    expect(alertSpy).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('R2-B1: an outcome-unknown returned error (uncertain) repaints once, never pushes, and shows the action text', async () => {
    del.deleteMovementReport.mockResolvedValue({ ok: false, uncertain: true, error: "We couldn't confirm the movement report was deleted." })
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    await clickDelete()
    expect(toast.error).toHaveBeenCalledWith("We couldn't confirm the movement report was deleted.")
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the one safe refresh (probe, then router.refresh)
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('R3-B1: a same-instance retry that returns a definite error settles an owed refresh once (the server answered, so the owed refresh runs)', async () => {
    // An earlier rejected attempt with the server unreachable left a refresh owed; the retry (server back) returns the zero-row error (no uncertain flag).
    ping.setReachable(false)
    del.deleteMovementReport.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    await clickDelete()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()

    ping.setReachable(true)
    del.deleteMovementReport.mockReset().mockResolvedValue({ ok: false, error: 'Movement report not found.' })
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed: Movement report not found.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('R3-B1: owed AND uncertain still refreshes only once', async () => {
    ping.setReachable(false)
    del.deleteMovementReport.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<DeleteMovementButton id="m1" isSuperAdmin />)
    await clickDelete()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()

    ping.setReachable(true)
    del.deleteMovementReport.mockReset().mockResolvedValue({ ok: false, uncertain: true, error: 'Unsure.' })
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Unsure.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('stays pending on a slow server: buttons disabled, Escape ignored, no second call', async () => {
    const slow = deferred<{ ok: true }>()
    del.deleteMovementReport.mockReturnValue(slow.promise)
    render(<DeleteMovementButton id="m1" isSuperAdmin />)
    openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(del.deleteMovementReport).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    await act(async () => { slow.resolve({ ok: true }) })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Movement report deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('rejected delete: error toast (no alert), repaints once (the delete may have landed), never pushes, closes, and a retry works', async () => {
    del.deleteMovementReport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    await clickDelete()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again.')
    expect(alertSpy).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()

    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Movement report deleted'))
    expect(del.deleteMovementReport).toHaveBeenCalledTimes(2)
    expect(del.deleteMovementReport).toHaveBeenLastCalledWith('m1', { revalidate: true })
    expect(push).toHaveBeenCalledWith('/list')
  })

  it('rejected delete with the server unreachable: no router.refresh, the connection toast is shown, the fixed failure text stays', async () => {
    ping.setReachable(false)
    del.deleteMovementReport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DeleteMovementButton id="m1" isSuperAdmin />)
    await clickDelete()
    expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no alert, no repaint, dialog closes', async () => {
    del.deleteMovementReport.mockRejectedValueOnce(nextRedirect())
    render(<DeleteMovementButton id="m1" isSuperAdmin redirectTo="/list" />)
    await clickDelete()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(alertSpy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('renders nothing for a non-super-admin', () => {
    const { container } = render(<DeleteMovementButton id="m1" isSuperAdmin={false} />)
    expect(container.innerHTML).toBe('')
  })

  it('keeps hook order across an isSuperAdmin flip (hooks run before the gate)', () => {
    const { container, rerender } = render(<DeleteMovementButton id="m1" isSuperAdmin={false} />)
    expect(container.innerHTML).toBe('')
    rerender(<DeleteMovementButton id="m1" isSuperAdmin />)
    expect(trigger()).toBeInTheDocument()
  })
})
