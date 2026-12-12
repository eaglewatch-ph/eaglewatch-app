// The edit action can answer { ok: true, warning }: the sound-off saved but the
// DTR cell it anchors to will not follow it. The card must say so and stay open
// (closing straight away hid it), then ask the parent to refresh when closed.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({
  confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn(),
}))
const editGuardSoundoffWithReason = vi.fn()
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: (...a: unknown[]) => editGuardSoundoffWithReason(...a),
  createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))

import SoundoffCellCard, { type SoundoffSummary } from '../SoundoffCellCard'

const onClose = vi.fn()
const START: SoundoffSummary = {
  id: 's-start', type: 'start', shift: 'DS', hoursRendered: null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
  submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
  editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
}
const TARGET = {
  guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: null,
  startSoundoff: START, endSoundoff: null, dayOffSoundoff: null,
  guardId: 'g1', detachmentId: 'd1', entryId: 'e1', confirmed: false, manuallyEdited: true, dtrStatus: 'present',
}
const WARNING = "The sound-off was saved, but this day's DTR hours did not change because the DTR cell was hand-edited. Edit the DTR cell to change pay."

const save = async () => {
  render(<SoundoffCellCard target={TARGET} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
  fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
}

beforeEach(() => { editGuardSoundoffWithReason.mockReset() })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('SoundoffCellCard edit with a truthfulness warning', () => {
  it('shows the warning (role=status), closes the form, and keeps the card open', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true, warning: WARNING })
    await save()
    expect(await screen.findByRole('status')).toHaveTextContent(WARNING)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByText('Maria Santos')).toBeInTheDocument()
    // R6-B2: the card sends the shift/hours it loaded, so the locked edit refuses a row someone changed since (no last-write-wins).
    expect(editGuardSoundoffWithReason.mock.calls[0][0]).toMatchObject({ expected: { shift: 'DS', hours: null } })
  })

  it('asks the parent to refresh when the user then closes the card (the edit did save)', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true, warning: WARNING })
    await save()
    await screen.findByRole('status')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  // FAILS IF Escape closes with the stale first-render refresh flag (onClose(false)) and the grid keeps showing the pre-edit values.
  it('Escape after the warned save also asks the parent to refresh', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true, warning: WARNING })
    await save()
    await screen.findByRole('status')
    // Escape is ignored until the save's transition has settled, so retry the key until it takes.
    await waitFor(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledWith(true)
    })
  })

  it('no warning: unchanged — closes at once with a refresh', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true })
    await save()
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('an error keeps the form open and shows the error, no warning', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ error: 'nope' })
    await save()
    expect(await screen.findByText('nope')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  // R1-B8: the card is handed a newer row (a reload / parent refresh) while its edit form is open: the stale-value baseline stays what the
  // form opened with, so the locked edit refuses the draft instead of writing the old shift back over the other editor's.
  it('sends the shift it opened with when the open card is handed a newer row before saving', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true })
    const { rerender } = render(<SoundoffCellCard target={TARGET} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    rerender(<SoundoffCellCard target={{ ...TARGET, startSoundoff: { ...START, shift: 'NS' as const } }} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(editGuardSoundoffWithReason).toHaveBeenCalledTimes(1))
    expect(editGuardSoundoffWithReason.mock.calls[0][0]).toMatchObject({ expected: { shift: 'DS', hours: null } })
  })

  // R2-B2 / R3-B2: the card is handed a different row of the same shape (another cell, another guard, picked on the mounted card) while the form is
  // open: the draft was made for the old row, so it is closed rather than saved under the new heading (the id pinned with the draft would
  // rewrite guard A's row while guard B's name is shown).
  it('closes the draft and sends nothing when the open card is handed another row with the same shift and hours', async () => {
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true })
    const { rerender } = render(<SoundoffCellCard target={TARGET} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    rerender(<SoundoffCellCard target={{ ...TARGET, startSoundoff: { ...START, id: 's-other' } }} revalidatePath="/dashboard/reports/dmc" onClose={onClose} />)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(editGuardSoundoffWithReason).not.toHaveBeenCalled()
  })
})
