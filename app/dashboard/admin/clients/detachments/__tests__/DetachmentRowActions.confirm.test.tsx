import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import userEvent from '@testing-library/user-event'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const deleteDetachment = vi.fn()
const updateDetachmentStatus = vi.fn()
vi.mock('../actions', () => ({
  deleteDetachment: (...a: unknown[]) => deleteDetachment(...a),
  updateDetachmentStatus: (...a: unknown[]) => updateDetachmentStatus(...a),
}))
const undoDetachmentStatusChange = vi.fn()
vi.mock('../bulk-actions', () => ({
  undoDetachmentStatusChange: (...a: unknown[]) => undoDetachmentStatusChange(...a),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'
const TERMINATE_REJECTED = 'Termination failed — check your connection and try again. It may already be recorded.'
vi.mock('../DetachmentCommandDrawer', () => ({ default: () => null }))

import DetachmentRowActions from '../DetachmentRowActions'
import { TERMINATION_COPY } from '@/lib/detachments/termination'

const base = {
  detachment_id: null, status: 'operational', contact_number: null, email: null, address_1: null,
  address_2: null, city: 'Makati', area: null, uniform_type: null, duty_ds_start: null, start_date: null, end_date: null,
}
const A = { ...base, id: 'det-a', name: 'Alpha Mall' }
const B = { ...base, id: 'det-b', name: 'Bravo Tower' }

const row = (d: typeof A) => (
  <DetachmentRowActions detachment={d} clientName="Client" dcName={null} dcContact={null}
    rosterClusterIds={[d.id]} canEdit canRoster />
)
// Radix DropdownMenu opens on pointerdown — fireEvent.click never opens it in jsdom.
// A Radix modal (the Terminate dialog, the delete AlertDialog) sets pointer-events:none on <body> and
// restores it in a passive-effect cleanup that can run a beat AFTER its content has left the DOM, so a
// click right after 'the dialog is gone' can land on a still-locked body (user-event throws). Wait for
// the unlock before driving the menu again.
async function openDeleteFor(index = 0) {
  await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
  const user = userEvent.setup()
  await user.click(screen.getAllByRole('button', { name: /^(Alpha Mall|Bravo Tower) actions$/, hidden: true })[index])
  await user.click(await screen.findByRole('menuitem', { name: /delete/i }))
}

// Click a toast action (Terminate / Undo) from a test. A bare act(() => onClick()) loses the update: if its flush
// suspends on the delete button's still-pending useTransition, React's sync act path returns early, sets
// actQueue = null and abandons the queued work, so setTerminateOpen(true) never renders. That is a lost update,
// not slowness. Settle the delete dialog's post-submit updates first, then use an awaited act.
async function clickToastAction(onClick: () => void) {
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  await act(async () => onClick())
}

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  // Full reset (not just clear): clearAllMocks keeps implementations AND queued *Once values, so a test that
  // times out or fails before consuming its own would leak them into later tests as victims.
  for (const m of [deleteDetachment, updateDetachmentStatus, undoDetachmentStatusChange, refresh, breadcrumb,
    toast.success, toast.error, toast.info, toast.warning, toast.message]) m.mockReset()
  deleteDetachment.mockResolvedValue({ ok: true })
  updateDetachmentStatus.mockResolvedValue({ ok: true, undoToken: null })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('DetachmentRowActions delete confirmation', () => {
  it('opens an in-app alertdialog naming the detachment, never window.confirm, and does nothing yet', async () => {
    render(row(A))
    await openDeleteFor()
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent('Delete the "Alpha Mall" detachment?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteDetachment).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDetachment).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm deletes ONLY the clicked row, toasts, refreshes and closes', async () => {
    render(<>{row(A)}{row(B)}</>)
    await openDeleteFor(1)
    expect(await dialog()).toHaveTextContent('Bravo Tower')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted “Bravo Tower”'))
    expect(deleteDetachment).toHaveBeenCalledTimes(1)
    expect(deleteDetachment).toHaveBeenCalledWith('det-b')
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<{ ok: true }>()
    deleteDetachment.mockReturnValue(slow.promise)
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteDetachment).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted “Alpha Mall”'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok:false } error toasts it, closes, refreshes nothing, and a retry works', async () => {
    deleteDetachment.mockResolvedValueOnce({ ok: false, error: 'Read-only access' })
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Read-only access'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await openDeleteFor()
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted “Alpha Mall”'))
    expect(deleteDetachment).toHaveBeenCalledTimes(2)
  })

  it('a REJECTED call toasts the fixed sentence (never the caught text; no unhandled rejection), records it, re-reads once, closes, and a retry works', async () => {
    deleteDetachment.mockRejectedValueOnce(new Error('Not signed in'))
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Not signed in'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await openDeleteFor()
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted “Alpha Mall”'))
  })

  it('a REJECTED delete with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays, and a returned error after it still re-reads once', async () => {
    ping.setReachable(false)
    deleteDetachment.mockRejectedValueOnce(new Error('network'))
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // the server is back; the retry comes back with a returned error (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    deleteDetachment.mockResolvedValueOnce({ ok: false, error: 'Read-only access' })
    await openDeleteFor()
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Read-only access'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deleteDetachment.mockRejectedValueOnce(new Error(''))
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    deleteDetachment.mockRejectedValueOnce(nextRedirect())
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteDetachment).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('the dialog survives the dropdown menu closing (rendered outside the menu content)', async () => {
    render(row(A))
    await openDeleteFor()
    await dialog()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /delete/i, hidden: true })).toBeNull()
  })
})

describe('DetachmentRowActions blocked delete', () => {
  const blocked = { ok: false as const, error: 'Cannot delete', blockers: [{ table: 'employees', count: 3 }] }

  // Delete -> blocked -> the toast's "Set to Terminated" action.
  async function blockedThenAction(d = A) {
    deleteDetachment.mockResolvedValueOnce(blocked)
    render(row(d))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    const [msg, opts] = toast.error.mock.calls[0]
    return { msg, opts }
  }
  const terminateDialog = () => screen.findByRole('dialog', { name: /Terminate/ })

  it('toasts the blockers with a 12 s "Set to Terminated" action that OPENS the date dialog (no direct status write)', async () => {
    const { msg, opts } = await blockedThenAction()
    expect(msg).toBe('Cannot delete')
    expect(opts.description).toBe('Linked records: 3 assigned guards.')
    expect(opts.duration).toBe(12000)
    expect(opts.action.label).toBe('Set to Terminated')
    expect(refresh).not.toHaveBeenCalled()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    expect(dlg).toHaveTextContent('Terminate Alpha Mall')
    expect((within(dlg).getByLabelText('Termination date') as HTMLInputElement).value).toBe('2026-10-07')
    expect(updateDetachmentStatus).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('confirming the dialog calls updateDetachmentStatus with the date and the status the row showed, then toasts and refreshes', async () => {
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.change(within(dlg).getByLabelText('Termination date'), { target: { value: '2026-09-30' } })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('“Alpha Mall” set to Terminated', undefined))
    expect(updateDetachmentStatus).toHaveBeenCalledTimes(1)
    expect(updateDetachmentStatus).toHaveBeenCalledWith('det-a', 'terminated', { endDate: '2026-09-30', expectedStatus: 'operational' })
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Terminate/ })).toBeNull())
  })

  it('a stale refusal shows the error inside the dialog, keeps it open, does not toast success, and REFRESHES so the menu self-heals', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: TERMINATION_COPY.stale })
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    expect(await within(dlg).findByText(TERMINATION_COPY.stale)).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: /Terminate/ })).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('any other { ok:false } error shows in the dialog and does NOT refresh (nothing is out of date)', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: 'Store not found.' })
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    expect(await within(dlg).findByText('Store not found.')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: /Terminate/ })).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a stale refusal then a reopen starts clean (the old error does not linger)', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: TERMINATION_COPY.stale })
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    let dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await within(dlg).findByText(TERMINATION_COPY.stale)
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Terminate/ })).toBeNull())
    await clickToastAction(() => opts.action.onClick())
    dlg = await terminateDialog()
    expect(within(dlg).queryByText(TERMINATION_COPY.stale)).toBeNull()
  })

  it('a thrown gate denial / rejection toasts the fixed sentence (never the caught text), closes the dialog and re-reads once', async () => {
    updateDetachmentStatus.mockRejectedValueOnce(new Error('Read-only access'))
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(TERMINATE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Read-only access'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Terminate/ })).toBeNull())
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:terminate')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

  })

  it('a REJECTED termination with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays', async () => {
    ping.setReachable(false)
    updateDetachmentStatus.mockRejectedValueOnce(new Error('network'))
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(TERMINATE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('another { ok:false } error after an unreachable rejected termination owes the re-read to the dialog close (the first call may have landed)', async () => {
    ping.setReachable(false)
    updateDetachmentStatus.mockRejectedValueOnce(new Error('network'))
    const { opts } = await blockedThenAction()
    await clickToastAction(() => opts.action.onClick())
    let dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Terminate/ })).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: 'Store not found.' })
    await clickToastAction(() => opts.action.onClick())
    dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    expect(await within(dlg).findByText('Store not found.')).toBeInTheDocument()
    // the dialog is open with the error: no refresh under it (fresh props would wipe what is typed) ...
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // ... the owed refresh runs when it closes
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection of the termination toasts nothing, records nothing and does not refresh', async () => {
    updateDetachmentStatus.mockRejectedValueOnce(nextRedirect())
    const { opts } = await blockedThenAction()
    toast.error.mockClear()
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(updateDetachmentStatus).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(dlg).getByRole('button', { name: 'Terminate' })).not.toBeDisabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the termination call uses its own busy state: it does not put the delete dialog back into "Deleting…"', async () => {
    const slow = deferred<{ ok: true; undoToken: null }>()
    updateDetachmentStatus.mockReturnValue(slow.promise)
    const { opts } = await blockedThenAction()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickToastAction(() => opts.action.onClick())
    const dlg = await terminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(updateDetachmentStatus).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(dlg).getByRole('button', { name: 'Terminate' })).toBeDisabled())
    slow.resolve({ ok: true, undoToken: null })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Terminate/ })).toBeNull())
    await openDeleteFor()
    // The lazy dialog mounts first and its pending flag clears a render later: poll, don't sample once.
    await waitFor(() => expect(confirmBtn('Delete')()).toBeEnabled())
    await waitFor(() => expect(confirmBtn('Cancel')()).toBeEnabled())
  })

  it('an already-terminated detachment gets no "Set to Terminated" action', async () => {
    deleteDetachment.mockResolvedValueOnce(blocked)
    render(row({ ...A, status: 'terminated' }))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error.mock.calls[0][1].action).toBeUndefined()
  })
})

describe('DetachmentRowActions termination undo toast (showStatusChangedToast branches)', () => {
  // Terminate with an undo token, then pull the Undo action off the success toast.
  async function terminateAndGetUndo() {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: true, undoToken: 'tok-1' })
    deleteDetachment.mockResolvedValueOnce({ ok: false, error: 'Cannot delete', blockers: [{ table: 'employees', count: 3 }] })
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    await clickToastAction(() => toast.error.mock.calls[0][1].action.onClick())
    const dlg = await screen.findByRole('dialog', { name: /Terminate/ })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const [, opts] = toast.success.mock.calls[0]
    expect(opts.duration).toBe(10000)
    expect(opts.action.label).toBe('Undo')
    refresh.mockClear()
    return opts.action.onClick as () => void
  }

  it('a clean undo toasts success and refreshes', async () => {
    undoDetachmentStatusChange.mockResolvedValueOnce({ ok: true, restored: 1, skipped: 0, message: 'Restored 1 store.' })
    const undo = await terminateAndGetUndo()
    undo()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored 1 store.'))
    expect(undoDetachmentStatusChange).toHaveBeenCalledWith('tok-1')
    expect(toast.warning).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a partial undo (skipped > 0) is a warning, not a success', async () => {
    undoDetachmentStatusChange.mockResolvedValueOnce({ ok: true, restored: 1, skipped: 2, message: '1 restored, 2 skipped.' })
    const undo = await terminateAndGetUndo()
    undo()
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('1 restored, 2 skipped.'))
    expect(toast.success).toHaveBeenCalledTimes(1) // only the original "set to Terminated"
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a refused undo ({ ok:false }) toasts the error and still refreshes', async () => {
    undoDetachmentStatusChange.mockResolvedValueOnce({ ok: false, error: 'This undo has expired.' })
    const undo = await terminateAndGetUndo()
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This undo has expired.'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a rejected undo call toasts "Undo failed. Try again."', async () => {
    undoDetachmentStatusChange.mockRejectedValueOnce(new Error('network'))
    const undo = await terminateAndGetUndo()
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undo failed. Try again.'))
  })
})

describe('DetachmentRowActions: ok / stale results repaint through the reachability probe', () => {
  const blocked = { ok: false as const, error: 'Cannot delete', blockers: [{ table: 'employees', count: 3 }] }

  // Delete -> blocked -> "Set to Terminated" -> the date dialog, ready to confirm.
  async function toTerminateDialog() {
    deleteDetachment.mockResolvedValueOnce(blocked)
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    const opts = toast.error.mock.calls[0][1]
    await clickToastAction(() => opts.action.onClick())
    return screen.findByRole('dialog', { name: /Terminate/ })
  }

  it('delete ok with the server unreachable: the success toast shows, no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    render(row(A))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted “Alpha Mall”'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('terminate ok with the server unreachable: no refresh, the connection toast is shown, the dialog closes', async () => {
    const dlg = await toTerminateDialog()
    ping.setReachable(false)
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('“Alpha Mall” set to Terminated', undefined))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Terminate/ })).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the termination Undo repaints once more through the probe once the undo returned', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: true, undoToken: 'tok-1' })
    undoDetachmentStatusChange.mockResolvedValueOnce({ ok: true, skipped: 0, message: 'Restored “Alpha Mall”' })
    const dlg = await toTerminateDialog()
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const opts = toast.success.mock.calls[0][1]
    await act(async () => opts.action.onClick())
    await waitFor(() => expect(undoDetachmentStatusChange).toHaveBeenCalledWith('tok-1'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('a stale refusal with the server unreachable: the error stays in the open dialog, no refresh, the connection toast is shown', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: TERMINATION_COPY.stale })
    const dlg = await toTerminateDialog()
    ping.setReachable(false)
    fireEvent.click(within(dlg).getByRole('button', { name: 'Terminate' }))
    expect(await within(dlg).findByText(TERMINATION_COPY.stale)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: /Terminate/ })).toBeInTheDocument()
  })
})
