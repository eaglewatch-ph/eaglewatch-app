import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteDtrEntry = vi.fn()
const confirmDtrEntry = vi.fn()
vi.mock('@/lib/dtr-actions', () => ({
  confirmDtrEntry: (...a: unknown[]) => confirmDtrEntry(...a), unconfirmDtrEntry: vi.fn(),
  deleteDtrEntry: (...a: unknown[]) => deleteDtrEntry(...a),
}))
const deleteGuardSoundoffSilent = vi.fn()
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(),
  deleteGuardSoundoffSilent: (...a: unknown[]) => deleteGuardSoundoffSilent(...a),
}))

import SoundoffCellCard, { type SoundoffSummary } from '../SoundoffCellCard'

const onClose = vi.fn()
const PATH = '/dashboard/reports/dmc'
const so = (id: string, type: 'start' | 'end'): SoundoffSummary => ({
  id, type, shift: 'DS', hoursRendered: type === 'end' ? 12 : null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
  submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
  editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
})
const TARGET = {
  guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: null,
  startSoundoff: so('s-start', 'start'), endSoundoff: so('s-end', 'end'), dayOffSoundoff: null,
  guardId: 'g1', detachmentId: 'd1', storeId: 's1', entryId: 'e1', confirmed: false, manuallyEdited: true, dtrStatus: 'present', timeIn: '2026-10-03T00:00:00+00:00', timeOut: null, hours: 12, editedAt: '2026-10-03T05:00:00+00:00', rev: 1790000000000,
}
const renderIt = (hideDtrFooter = false) => render(
  <SoundoffCellCard target={TARGET} revalidatePath={PATH} onClose={onClose} hideDtrFooter={hideDtrFooter} />,
)
const panelDelete = () => screen.getByRole('button', { name: 'Delete' })
const footerDelete = () => screen.getByRole('button', { name: 'Delete entry' })
const notDismissed = () => {
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByText('Maria Santos')).toBeInTheDocument()
}

beforeEach(() => {
  deleteDtrEntry.mockResolvedValue({ ok: true })
  deleteGuardSoundoffSilent.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

// #2947 R4-B2: a Day-Off that replaced the cell after this card opened must not be confirmed as the cell the SA looked at
describe('SoundoffCellCard Confirm', () => {
  it('sends the scope the card showed (post, store, status) with the entry id', async () => {
    confirmDtrEntry.mockResolvedValue({ ok: true })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(confirmDtrEntry).toHaveBeenCalledWith('e1', PATH, { detachmentId: 'd1', storeId: 's1', status: 'present', timeIn: '2026-10-03T00:00:00+00:00', timeOut: null, hours: 12, editedAt: '2026-10-03T05:00:00+00:00', rev: 1790000000000 })
  })
})

// #65: keyboard users could Tab out of the card behind it and had no Escape; a screen reader heard no dialog.
describe('SoundoffCellCard as a dialog', () => {
  // FAILS IF the card loses role="dialog" / aria-modal / its heading as the name, or Escape stops taking the same path as the Close button.
  it('is a named modal dialog and Escape closes it like Close', () => {
    renderIt()
    const dlg = screen.getByRole('dialog')
    expect(dlg).toHaveAttribute('aria-modal', 'true')
    expect(dlg).toHaveAccessibleName('Maria Santos')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(false)
  })
})

// #3259 / #60: the server refuses Confirm, Unconfirm and Delete entry on a cell of the viewer's own employee record, so a non-admin must not be shown them
describe('SoundoffCellCard on the viewer\'s own record', () => {
  const OWN = 'abcdef01-0000-4000-8000-00000000000a'
  const own = { ...TARGET, guardId: OWN }
  const viewer = (isAdmin: boolean, ownEmployeeIds: string[]) => ({ userId: 'u2', isAdmin, saDetachmentIds: ['d1'], ownEmployeeIds })
  const renderOwn = (v: ReturnType<typeof viewer>, target = own) => render(<SoundoffCellCard target={target} revalidatePath={PATH} onClose={onClose} viewer={v} />)

  // FAILS IF an SA still sees buttons on their own cell that only end in the server's refusal.
  it('a non-admin sees no Confirm / Unconfirm / Delete entry, and the reason instead (an uppercase own id too)', () => {
    renderOwn(viewer(false, [OWN]), { ...own, guardId: OWN.toUpperCase() })
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete entry' })).toBeNull()
    expect(screen.getByText(/your own time record/)).toBeInTheDocument()
    cleanup()
    renderOwn(viewer(false, [OWN]), { ...own, confirmed: true })
    expect(screen.queryByRole('button', { name: 'Unconfirm' })).toBeNull()
    // FAILS IF the pending End tab still offers a backfill the server refuses on the SA's own record (createGuardSoundoffAsSA).
    cleanup()
    renderOwn(viewer(false, [OWN]), { ...own, endSoundoff: null as never })
    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
    expect(screen.getByText(/End of Duty not yet submitted/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Create End of Duty/ })).toBeNull()
  })

  // FAILS IF the hiding is applied to everyone (an admin, or an SA on a colleague's cell, loses Confirm / Delete entry).
  it('an admin, and a non-admin on another guard\'s cell, keep the buttons and see no reason', () => {
    renderOwn(viewer(true, []))
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete entry' })).toBeInTheDocument()
    expect(screen.queryByText(/your own time record/)).toBeNull()
    cleanup()
    renderOwn(viewer(false, ['abcdef01-0000-4000-8000-00000000000b']))
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
    expect(screen.queryByText(/your own time record/)).toBeNull()
    cleanup()
    renderOwn(viewer(false, [OWN]), { ...own, guardId: 'abcdef01-0000-4000-8000-00000000000b', endSoundoff: null as never })
    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
    expect(screen.getByRole('button', { name: /Create End of Duty/ })).toBeInTheDocument()
  })
})

// R1-B2: a refused Confirm (the duty changed) must be visible in the normal viewing state, where the inline error is not rendered
describe('SoundoffCellCard refused Confirm', () => {
  it('toasts the refusal and keeps the card open', async () => {
    confirmDtrEntry.mockResolvedValue({ error: 'This duty changed after you opened it. Reload the page and check it again.' })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This duty changed after you opened it. Reload the page and check it again.'))
    notDismissed()
  })
})

describe('SoundoffCellCard delete sound-off confirmation', () => {
  it('opens an in-app alertdialog (Trash copy), never window.confirm, and does nothing yet', async () => {
    renderIt()
    fireEvent.click(panelDelete())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this sound-off?')
    expect(dlg).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(dlg).not.toHaveTextContent('cannot be undone')
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteGuardSoundoffSilent).not.toHaveBeenCalled()
    expect(deleteDtrEntry).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and leaves the card open', async () => {
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteGuardSoundoffSilent).not.toHaveBeenCalled()
    notDismissed()
  })

  it('Escape in the confirm closes only the confirm, not the card', async () => {
    renderIt()
    fireEvent.click(panelDelete())
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteGuardSoundoffSilent).not.toHaveBeenCalled()
    notDismissed()
  })

  it('a click inside the confirm does not bubble to the card backdrop', async () => {
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialog())
    notDismissed()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('Confirm deletes the sound-off on the ACTIVE tab once, toasts, and closes the card only via onClose(true)', async () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sound-off moved to Trash'))
    expect(deleteGuardSoundoffSilent).toHaveBeenCalledTimes(1)
    expect(deleteGuardSoundoffSilent).toHaveBeenCalledWith('s-end', PATH)
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(true)
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call, card not closed', async () => {
    const slow = deferred<unknown>()
    deleteGuardSoundoffSilent.mockReturnValue(slow.promise)
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(deleteGuardSoundoffSilent).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sound-off moved to Trash'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a returned error toasts (the card only renders its inline error inside the edit form), closes the confirm, keeps the card open, and a retry works', async () => {
    deleteGuardSoundoffSilent.mockResolvedValueOnce({ error: 'You do not have permission to delete this sound-off.' })
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not have permission to delete this sound-off.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    notDismissed()

    await clickWhenEnabled(panelDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sound-off moved to Trash'))
    expect(deleteGuardSoundoffSilent).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a rejected call toasts the fixed failure sentence (never the caught text), closes the confirm, and a retry works', async () => {
    deleteGuardSoundoffSilent.mockRejectedValueOnce(new Error('Network down'))
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    notDismissed()

    await clickWhenEnabled(panelDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sound-off moved to Trash'))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a rejection with no message gets the fixed failure sentence', async () => {
    deleteGuardSoundoffSilent.mockRejectedValueOnce('boom')
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the confirm', async () => {
    deleteGuardSoundoffSilent.mockRejectedValueOnce(nextRedirect())
    renderIt()
    fireEvent.click(panelDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteGuardSoundoffSilent).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('SoundoffCellCard delete DTR entry confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    renderIt()
    fireEvent.click(footerDelete())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this DTR entry?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    expect(deleteGuardSoundoffSilent).not.toHaveBeenCalled()
  })

  it('is not offered when the footer is hidden (Sound-off surface)', () => {
    renderIt(true)
    expect(screen.queryByRole('button', { name: 'Delete entry' })).toBeNull()
  })

  it('Cancel runs nothing and leaves the card open', async () => {
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    notDismissed()
  })

  it('Escape in the confirm closes only the confirm, not the card', async () => {
    renderIt()
    fireEvent.click(footerDelete())
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDtrEntry).not.toHaveBeenCalled()
    notDismissed()
  })

  it('a click inside the confirm does not bubble to the card backdrop', async () => {
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialog())
    notDismissed()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('Confirm deletes the entry once, toasts, and closes the card only via onClose(true)', async () => {
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    expect(deleteDtrEntry).toHaveBeenCalledTimes(1)
    expect(deleteDtrEntry).toHaveBeenCalledWith('e1', PATH)
    expect(deleteGuardSoundoffSilent).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(true)
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call, card not closed', async () => {
    const slow = deferred<unknown>()
    deleteDtrEntry.mockReturnValue(slow.promise)
    renderIt()
    fireEvent.click(footerDelete())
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

  it('a returned error toasts (the card only renders its inline error inside the edit form), closes the confirm, keeps the card open, and a retry works', async () => {
    deleteDtrEntry.mockResolvedValueOnce({ error: 'Payroll period is closed. Ask an admin to reopen it.' })
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Payroll period is closed. Ask an admin to reopen it.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    notDismissed()

    await clickWhenEnabled(footerDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    expect(deleteDtrEntry).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a rejected call toasts the fixed failure sentence (never the caught text), closes the confirm, and a retry works', async () => {
    deleteDtrEntry.mockRejectedValueOnce(new Error('Network down'))
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    notDismissed()

    await clickWhenEnabled(footerDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DTR entry deleted'))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a rejection with no message gets the fixed failure sentence', async () => {
    deleteDtrEntry.mockRejectedValueOnce('boom')
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the confirm', async () => {
    deleteDtrEntry.mockRejectedValueOnce(nextRedirect())
    renderIt()
    fireEvent.click(footerDelete())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDtrEntry).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('SoundoffCellCard reused-photo badge', () => {
  const withPhoto = (photoReused?: boolean): SoundoffSummary => ({
    ...so('s-start', 'start'), photoUrl: 'https://x.test/a.jpg', ...(photoReused === undefined ? {} : { photoReused }),
  })
  const renderWith = (s: SoundoffSummary) =>
    render(<SoundoffCellCard target={{ ...TARGET, startSoundoff: s, endSoundoff: null }} revalidatePath={PATH} onClose={onClose} />)

  it('shows the amber "Reused photo" badge with its explanation when photoReused is true', () => {
    renderWith(withPhoto(true))
    const badge = screen.getByText(/Reused photo/)
    expect(badge).toHaveAttribute('title', expect.stringContaining('also on another sound-off by this guard'))
  })

  it('shows no badge when photoReused is false or absent', () => {
    renderWith(withPhoto(false))
    expect(screen.queryByText(/Reused photo/)).toBeNull()
    cleanup()
    renderWith(withPhoto())
    expect(screen.queryByText(/Reused photo/)).toBeNull()
  })

  it('shows no badge when there is no photo, even if photoReused is true', () => {
    renderWith({ ...so('s-start', 'start'), photoReused: true })
    expect(screen.queryByText(/Reused photo/)).toBeNull()
  })
})
