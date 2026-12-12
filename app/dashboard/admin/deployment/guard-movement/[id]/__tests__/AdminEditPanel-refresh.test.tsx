import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

// One render per click. updateMovementReport / updateMovementTypedFields no longer
// revalidatePath, so this panel must repaint itself: exactly once per click, and
// on EVERY path where the field save may already have committed — a refused or
// rejected status step must not leave the page showing the old fields.

const refresh = vi.fn()
const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), message: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const mocks = vi.hoisted(() => ({
  updateMovementReport: vi.fn(),
  updateMovementTypedFields: vi.fn(),
  dispatchMovementTransition: vi.fn(),
  revertMovementAndReassign: vi.fn(),
}))
vi.mock('@/lib/movements/revert-reassign-actions', () => ({ revertMovementAndReassign: mocks.revertMovementAndReassign }))
// The "Reassign to an open store" picker: one button that picks an open store.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  updateMovementReport: mocks.updateMovementReport,
  updateMovementTypedFields: mocks.updateMovementTypedFields,
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/transition-dispatch', () => ({
  dispatchMovementTransition: mocks.dispatchMovementTransition,
}))
// Stub typed form: its Save button hands the panel an (empty) FormData, like the real forms.
vi.mock('@/lib/movements/form-registry', () => ({
  MOVEMENT_FORM_REGISTRY: {
    on_sick_leave: (props: { onSubmit: (fd: FormData) => Promise<{ ok: boolean; error?: string }> }) => (
      <button type="button" onClick={() => void props.onSubmit(new FormData())}>
        Typed save
      </button>
    ),
  },
}))

import AdminEditPanel from '../AdminEditPanel'

const audit = {
  submittedAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup', submittedByIsAdmin: false,
  reviewedAt: null, reviewedByName: null, reviewedByIsAdmin: false,
  editedAt: null, editedByName: null, editedByIsAdmin: false,
}
const guardMeta = { full_name: 'G One', guard_code: 'G1', position: 'SG', status: 'on_duty' }

function renderPanel(opts: { typed?: boolean; type?: string } = {}) {
  const movement_type = opts.type ?? (opts.typed ? 'on_sick_leave' : 'on_educational_leave')
  return render(
    <AdminEditPanel userId="u1"
      id="m1"
      initial={{
        movement_type, detachment_id: 'd1', effective_date: '2026-10-01', expected_return: null,
        notes: null, reviewer_notes: null, review_status: 'pending', applied_to_status: false,
      }}
      fullRow={opts.typed || opts.type ? { guard_id: 'g1', movement_type } : undefined}
      detachments={[{ id: 'd1', name: 'Det 1' }]}
      guardMeta={guardMeta}
      supervisorName="Sup"
      createdAt="2026-10-01T00:00:00Z"
      audit={audit}
    />,
  )
}

// Click inside an awaited act(): the handler's async continuation (mocked action
// resolving, setMessage, busy flags) then lands inside act instead of between awaits.
async function click(el: HTMLElement) {
  await act(async () => { fireEvent.click(el) })
}
const saveBtn = () => screen.getByRole('button', { name: /Save Changes|Saving/ })
async function clickSave() {
  await waitFor(() => expect((saveBtn() as HTMLButtonElement).disabled).toBe(false))
  await click(saveBtn())
}
async function settled() {
  await waitFor(() => expect((saveBtn() as HTMLButtonElement).disabled).toBe(false))
}
function pickStatus(value: string) {
  fireEvent.change(screen.getByDisplayValue('Pending'), { target: { value } })
}

let consoleErr: ReturnType<typeof vi.spyOn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  for (const f of Object.values(toast)) f.mockReset()
  consoleErr = vi.spyOn(console, 'error')
  refresh.mockReset()
  push.mockReset()
  mocks.updateMovementReport.mockReset().mockResolvedValue({ ok: true })
  mocks.updateMovementTypedFields.mockReset().mockResolvedValue({ ok: true })
  mocks.dispatchMovementTransition.mockReset().mockResolvedValue({ ok: true })
  mocks.revertMovementAndReassign.mockReset()
})

afterEach(() => {
  cleanup()
  resetSafeRefresh()
  // act() noise means a state update landed outside the test's awaited window.
  const noise = consoleErr.mock.calls.filter((c: unknown[]) => /not wrapped in act/.test(String(c[0])))
  consoleErr.mockRestore()
  expect(noise).toEqual([])
})

describe('AdminEditPanel typed-form submit', () => {
  it('refreshes once on ok', async () => {
    renderPanel({ typed: true })
    await click(screen.getByRole('button', { name: 'Typed save' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(mocks.updateMovementTypedFields).toHaveBeenCalledTimes(1)
  })

  it('does not refresh on { ok:false } and shows the error', async () => {
    mocks.updateMovementTypedFields.mockResolvedValue({ ok: false, error: 'Nope' })
    renderPanel({ typed: true })
    await click(screen.getByRole('button', { name: 'Typed save' }))
    expect(await screen.findByText('Nope')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('AdminEditPanel save()', () => {
  it('field save fails: error shown, no refresh, no status step', async () => {
    mocks.updateMovementReport.mockResolvedValue({ ok: false, error: 'Field boom' })
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText('Field boom')).toBeTruthy()
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()
  })

  it('typed row: reviewer-notes save fails keeps its own copy and does not refresh', async () => {
    mocks.updateMovementReport.mockResolvedValue({ ok: false })
    renderPanel({ typed: true })
    await clickSave()
    expect(await screen.findByText('Reviewer notes save failed')).toBeTruthy()
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('field save ok, status unchanged: refreshes once', async () => {
    renderPanel()
    await clickSave()
    expect(await screen.findByText('Saved')).toBeTruthy()
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()
  })

  it('field save ok + status change (no reason policy), transition ok: ONE refresh, not two', async () => {
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText('Saved')).toBeTruthy()
    await settled()
    expect(mocks.dispatchMovementTransition).toHaveBeenCalledWith('m1', 'pending', 'acknowledged')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('field save ok, transition returns { ok:false }: error shown AND still repaints once', async () => {
    mocks.dispatchMovementTransition.mockResolvedValue({ ok: false, error: 'Transition refused' })
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText('Transition refused')).toBeTruthy()
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('field save ok, transition REJECTS: error shown AND still repaints once', async () => {
    mocks.dispatchMovementTransition.mockRejectedValue(new Error('network down'))
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText(/Status change failed — check your connection and try again/)).toBeTruthy()
    expect(screen.queryByText('network down')).toBeNull()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('field save ok, transition REJECTED as signed out: the signed-out note, no page re-read (it would redirect to /login and lose the form)', async () => {
    mocks.dispatchMovementTransition.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect(screen.queryByText(/check your connection/)).toBeNull()
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('status change needing the reason dialog: repaints once when it opens; Cancel adds none; Confirm adds its own one', async () => {
    renderPanel()
    pickStatus('flagged')
    await clickSave()
    expect(await screen.findByRole('dialog')).toBeTruthy()
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()

    // Cancel: no further refresh.
    await click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)

    // Re-open, Confirm ok: its own single refresh.
    pickStatus('flagged')
    await clickSave()
    await screen.findByRole('dialog')
    await settled()
    expect(refresh).toHaveBeenCalledTimes(2)
    fireEvent.change(screen.getByPlaceholderText(/Required/), { target: { value: 'needs fixing' } })
    await click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3))
    expect(mocks.dispatchMovementTransition).toHaveBeenCalledWith('m1', 'pending', 'flagged', 'needs fixing')
  })
})

// #2108: a SUCCESS repaint goes through the probe too (a bare router.refresh() on a dead connection hard-reloads the page); the save landed, so
// its toast is the default wording, never "your changes are still here". An uncertain result repaints once like a rejection.
describe('AdminEditPanel success paths use the safe refresh', () => {
  async function expectOfflineToastOnly() {
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything())
  }

  it('typed form submit ok with the server unreachable: no router.refresh, default toast', async () => {
    ping.setReachable(false)
    renderPanel({ typed: true })
    await click(screen.getByRole('button', { name: 'Typed save' }))
    expect(await screen.findByText('Saved')).toBeTruthy()
    await expectOfflineToastOnly()
  })

  it('save() ok with the server unreachable: no router.refresh, default toast, Save unlocks once decided', async () => {
    ping.setReachable(false)
    renderPanel()
    await clickSave()
    expect(await screen.findByText('Saved')).toBeTruthy()
    await settled()
    await expectOfflineToastOnly()
  })

  it('exit-details save ok with the server unreachable: no router.refresh, default toast', async () => {
    ping.setReachable(false)
    renderPanel({ type: 'resigned' })
    const btn = () => screen.getByRole('button', { name: /Save exit details|Saving/ }) as HTMLButtonElement
    await waitFor(() => expect(btn().disabled).toBe(false))
    await click(btn())
    await expectOfflineToastOnly()
  })

  it('reason dialog Confirm ok with the server unreachable: no router.refresh', async () => {
    renderPanel()
    pickStatus('flagged')
    await clickSave()
    await screen.findByRole('dialog')
    await settled()
    refresh.mockClear()
    ping.setReachable(false)
    fireEvent.change(screen.getByPlaceholderText(/Required/), { target: { value: 'needs fixing' } })
    await click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('save(): an uncertain field save repaints once and shows the fixed text', async () => {
    mocks.updateMovementReport.mockResolvedValue({ ok: false, uncertain: true, error: "We couldn't confirm your changes were saved." })
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText("We couldn't confirm your changes were saved.")).toBeTruthy()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()
  })

  it('typed form submit: an uncertain result repaints once', async () => {
    mocks.updateMovementTypedFields.mockResolvedValue({ ok: false, uncertain: true, error: 'Not sure' })
    renderPanel({ typed: true })
    await click(screen.getByRole('button', { name: 'Typed save' }))
    expect(await screen.findByText('Not sure')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('exit-details save: an uncertain result repaints once', async () => {
    mocks.updateMovementTypedFields.mockResolvedValue({ ok: false, uncertain: true, error: 'Not sure' })
    renderPanel({ type: 'resigned' })
    const btn = () => screen.getByRole('button', { name: /Save exit details|Saving/ }) as HTMLButtonElement
    await waitFor(() => expect(btn().disabled).toBe(false))
    await click(btn())
    expect(await screen.findByText('Not sure')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

// A server action REJECTS when the network drops, a deploy invalidates the action id, or
// the server crashes — possibly AFTER it committed. Every such path must show a message,
// clear its busy state, and repaint exactly once (the write may have landed).
describe('AdminEditPanel rejected actions', () => {
  const MSG = /check your connection and try again/

  it('save(): field save REJECTS — message, button re-enabled, ONE refresh, no status step', async () => {
    mocks.updateMovementReport.mockRejectedValue(new Error('network down'))
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText(/Save failed — check your connection and try again\./)).toBeTruthy()
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()
  })

  it('save(): field save REJECTS with the server unreachable — no router.refresh, the unsaved-edits toast is shown, the fixed text stays, no status step', async () => {
    ping.setReachable(false)
    mocks.updateMovementReport.mockRejectedValue(new Error('network down'))
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    expect(await screen.findByText(/Save failed — check your connection and try again\./)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()
  })

  it('an owed refresh survives the early exit: after an unreachable rejection, a later save that returns { ok:false } still runs the owed refresh', async () => {
    ping.setReachable(false)
    mocks.updateMovementReport.mockRejectedValueOnce(new Error('network down'))
    renderPanel()
    await clickSave()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // The server is back and answers with a returned error (nothing written, nothing revalidated): the owed refresh still runs.
    ping.setReachable(true)
    mocks.updateMovementReport.mockResolvedValue({ ok: false, error: 'Field boom' })
    await clickSave()
    expect(await screen.findByText('Field boom')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('typed form submit REJECTS — message, ONE refresh', async () => {
    mocks.updateMovementTypedFields.mockRejectedValue(new Error('network down'))
    renderPanel({ typed: true })
    await click(screen.getByRole('button', { name: 'Typed save' }))
    expect(await screen.findByText(MSG)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(mocks.updateMovementTypedFields).toHaveBeenCalledTimes(1)
  })

  it('reason dialog Confirm REJECTS — message, status select reverts, ONE added refresh, no stuck dialog', async () => {
    mocks.dispatchMovementTransition.mockRejectedValue(new Error('network down'))
    renderPanel()
    pickStatus('flagged')
    await clickSave()
    await screen.findByRole('dialog')
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1) // the field save
    fireEvent.change(screen.getByPlaceholderText(/Required/), { target: { value: 'needs fixing' } })
    await click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Status change failed — check your connection and try again\./)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect((screen.getByDisplayValue('Pending') as HTMLSelectElement).value).toBe('pending')
  })

  it('exit-details save REJECTS — message, button re-enabled, ONE refresh', async () => {
    mocks.updateMovementTypedFields.mockRejectedValue(new Error('network down'))
    renderPanel({ type: 'resigned' })
    const btn = () => screen.getByRole('button', { name: /Save exit details|Saving/ }) as HTMLButtonElement
    await waitFor(() => expect(btn().disabled).toBe(false))
    await click(btn())
    expect(await screen.findByText(MSG)).toBeTruthy()
    await waitFor(() => expect(btn().disabled).toBe(false))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

// #2435: after the editor gave the licence reason, a store that was closed on the retry only set the inline error (no prompt), and the Reassign
// carried no reason, so the licence box would open a second time.
describe('AdminEditPanel: a licence reason already given, then the store is closed', () => {
  const licence = { ok: false, error: 'Licence expired on 5 Mar 2026', licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true, unprovable: false } }
  const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
  const closed = { ok: false, error: SENTENCE, storeClosed: { kind: 'revert', canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' } }

  async function giveReasonThenMeetClosedStore(button: string) {
    fireEvent.change(await screen.findByLabelText('Reason for override'), { target: { value: 'approved by ops' } })
    fireEvent.click(await dialogBtn('Complete with this reason'))
    await waitFor(() => expect(mocks.dispatchMovementTransition).toHaveBeenCalledTimes(2))
    const second = mocks.dispatchMovementTransition.mock.calls[1]
    expect(second[4]).toBeUndefined() // the first call carried no closed-store answer
    expect(second[5]).toBe('approved by ops')
    // The store prompt replaced the licence box through a queue advance: it ignores input for QUEUE_ADVANCE_SETTLE_MS.
    expect(await dialog()).toHaveTextContent(SENTENCE)
    await waitFor(async () => expect(await dialogBtn(button)).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 2500 })
  }

  it('Restore without a store re-sends the status change WITH the reason; no second licence box', async () => {
    mocks.dispatchMovementTransition.mockReset().mockResolvedValueOnce(licence).mockResolvedValueOnce(closed).mockResolvedValue({ ok: true })
    renderPanel()
    pickStatus('acknowledged')
    await clickSave()
    await giveReasonThenMeetClosedStore('Restore without a store')
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(mocks.dispatchMovementTransition).toHaveBeenCalledTimes(3))
    expect(mocks.dispatchMovementTransition.mock.calls[2][4]).toBe(true)
    expect(mocks.dispatchMovementTransition.mock.calls[2][5]).toBe('approved by ops')
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
  })

  it('Reassign to an open store sends the reason too; no second licence box', async () => {
    mocks.dispatchMovementTransition.mockReset().mockResolvedValueOnce(licence).mockResolvedValueOnce(closed).mockResolvedValue({ ok: true })
    mocks.revertMovementAndReassign.mockResolvedValue({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    renderPanel()
    pickStatus('cancelled')
    await clickSave()
    const reasonDialog = await screen.findByRole('dialog')
    fireEvent.change(within(reasonDialog).getByRole('textbox'), { target: { value: 'wrong guard' } })
    await click(within(reasonDialog).getByRole('button', { name: 'Confirm' }))
    await giveReasonThenMeetClosedStore('Reassign to an open store')
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    fireEvent.click(await dialogBtn('Put back and reassign'))
    await waitFor(() => expect(mocks.revertMovementAndReassign).toHaveBeenCalledTimes(1))
    expect(mocks.revertMovementAndReassign).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'm1', kind: 'cancel', detachmentId: 'd-open', reason: 'wrong guard', licenceOverrideReason: 'approved by ops' }))
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
  })
})
