import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const MAYBE = 'Delete failed — check your connection and try again. It may already be deleted.'
const deleteDtrEntry = vi.fn()
const confirmDtrEntry = vi.fn()
vi.mock('@/lib/dtr-actions', () => ({
  editDtrEntry: vi.fn(), createDtrEntry: vi.fn(), confirmDtrEntry: (...a: unknown[]) => confirmDtrEntry(...a), unconfirmDtrEntry: vi.fn(),
  deleteDtrEntry: (...a: unknown[]) => deleteDtrEntry(...a),
}))

import EditCellModal from '../EditCellModal'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const onClose = vi.fn()
const TARGET = {
  mode: 'edit' as const, entryId: 'e1', detachmentId: 'd1', storeId: 's1', timeIn: '2026-10-03T00:00:00+00:00', timeOut: null, editedAt: '2026-10-03T05:00:00+00:00', rev: 1790000000000, guardName: 'Maria Santos', workDate: '2026-10-03',
  currentHours: 12, currentStatus: 'present', currentShift: 'DS' as const,
  currentConfirmed: false, currentManuallyEdited: true,
}
const renderIt = () => render(<EditCellModal target={TARGET} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
const openConfirm = () => {
  renderIt()
  fireEvent.click(screen.getByRole('button', { name: 'Delete entry' }))
}

beforeEach(() => {
  stubPing()
  deleteDtrEntry.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

// #2947 R4-B2: a Day-Off that replaced the cell after this dialog opened must not be confirmed as the cell the admin looked at
describe('EditCellModal Confirm', () => {
  it('sends the scope the dialog showed (post, store, status) with the entry id', async () => {
    confirmDtrEntry.mockResolvedValue({ ok: true })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(confirmDtrEntry).toHaveBeenCalledWith('e1', '/dashboard/reports/dmc', { detachmentId: 'd1', storeId: 's1', status: 'present', timeIn: '2026-10-03T00:00:00+00:00', timeOut: null, hours: 12, editedAt: '2026-10-03T05:00:00+00:00', rev: 1790000000000 })
  })
})

// #3259 / #60: every write on the viewer's own record is refused by the server, so the modal shows the reason and no form or action button
describe('EditCellModal on the viewer\'s own record', () => {
  // FAILS IF an SA is offered Save / Confirm / Delete entry (or an Add form) on their own record and only learns of the refusal after pressing one.
  it.each([
    ['edit', TARGET],
    ['create', { mode: 'create' as const, guardId: 'abcdef01-0000-4000-8000-00000000000a', guardName: 'Maria Santos', detachmentId: 'd1', workDate: '2026-10-03' }],
  ])('%s: no form, no write button, the reason and a Close', (_m, target) => {
    render(<EditCellModal target={target} revalidatePath="/dashboard/reports/dmc" onClose={onClose} ownRecord />)
    for (const name of ['Confirm', 'Unconfirm', 'Delete entry', 'Save edit', 'Add entry']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByText('Hours rendered')).toBeNull()
    expect(screen.getByText(/your own time record/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledWith(false)
  })

  // FAILS IF the own-record view replaces the editor for everyone (the default must stay the full form).
  it('without ownRecord the form and its buttons render', () => {
    renderIt()
    expect(screen.getByRole('button', { name: 'Save edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
  })
})

// #65: keyboard users could Tab out of the modal behind it and had no Escape; a screen reader heard no dialog.
describe('EditCellModal as a dialog', () => {
  const esc = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

  // FAILS IF either branch loses role="dialog" / aria-modal / its heading as the name, or Escape stops taking the pure-close path.
  it('the editor is a named modal dialog and Escape closes it without a refresh', () => {
    renderIt()
    const dlg = screen.getByRole('dialog')
    expect(dlg).toHaveAttribute('aria-modal', 'true')
    expect(dlg).toHaveAccessibleName('Edit DTR entry')
    esc()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(false)
  })

  // FAILS IF the read-only notice stays an anonymous overlay, focus is left behind it, or Escape does nothing there.
  it('the own-record notice is a named dialog, focus starts on Close, and Escape closes it', () => {
    render(<EditCellModal target={TARGET} revalidatePath="/dashboard/reports/dmc" onClose={onClose} ownRecord />)
    expect(screen.getByRole('dialog')).toHaveAccessibleName('DTR entry')
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus()
    esc()
    expect(onClose).toHaveBeenCalledWith(false)
  })
})

describe('EditCellModal delete-entry confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openConfirm()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this DTR entry?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing, leaves the modal open and keeps what was typed', async () => {
    renderIt()
    fireEvent.change(screen.getByPlaceholderText('Optional context for the edit'), { target: { value: 'half typed note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete entry' }))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Edit DTR entry')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Optional context for the edit')).toHaveValue('half typed note')
  })

  it('Escape in the confirm closes only the confirm, not the modal', async () => {
    openConfirm()
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    expect(screen.getByText('Edit DTR entry')).toBeInTheDocument()
  })

  it('a click inside the confirm does not bubble to the modal backdrop', async () => {
    openConfirm()
    fireEvent.click(await dialog())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('Confirm deletes the entry once, toasts, and closes the modal only through onClose(true)', async () => {
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    expect(deleteDtrEntry).toHaveBeenCalledTimes(1)
    expect(deleteDtrEntry).toHaveBeenCalledWith('e1', '/dashboard/reports/dmc')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(true)
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call, modal not closed', async () => {
    const slow = deferred<unknown>()
    deleteDtrEntry.mockReturnValue(slow.promise)
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(deleteDtrEntry).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a returned error toasts, shows inline, closes the confirm, keeps the modal open, and a retry works', async () => {
    deleteDtrEntry.mockResolvedValueOnce({ error: 'Payroll period is closed. Ask an admin to reopen it.' })
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Payroll period is closed. Ask an admin to reopen it.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Payroll period is closed. Ask an admin to reopen it.')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Delete entry' }))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    expect(deleteDtrEntry).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a rejected call shows the fixed sentence, records the breadcrumb, refreshes once, closes the confirm, and a retry works', async () => {
    deleteDtrEntry.mockRejectedValueOnce(new Error('Network down'))
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    expect(toast.error).not.toHaveBeenCalledWith('Network down')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dmc-cell:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()

    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Delete entry' }))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a rejected call with the server unreachable (h34): fixed sentence shown, no router.refresh, the connection toast shows, modal stays open', async () => {
    stubPing({ reachable: false })
    deleteDtrEntry.mockRejectedValueOnce(new Error('Network down'))
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Edit DTR entry')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deleteDtrEntry.mockRejectedValueOnce('boom')
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the confirm', async () => {
    deleteDtrEntry.mockRejectedValueOnce(nextRedirect())
    openConfirm()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDtrEntry).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('EditCellModal new entry', () => {
  it.each([['NS', 'NS'], [undefined, 'DS']] as const)('starts the Shift select from the create target (%s gives %s)', (shift, shown) => {
    render(<EditCellModal target={{ mode: 'create', guardId: 'g1', guardName: 'Guard A', detachmentId: 'd1', workDate: '2026-10-03', shift }} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
    expect(screen.getByRole<HTMLSelectElement>('option', { name: /night/i }).closest('select')!.value).toBe(shown)
  })
})
