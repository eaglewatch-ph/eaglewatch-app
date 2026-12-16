import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

// The shared undo runner behind the four bulk-undo surfaces: a refused-because-store-closed undo toasts "N undone, M kept because the old store has
// closed" with **Undo without a store**, whose confirm dialog is the ONLY path that calls the unassign action.
const m = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  crumb: vi.fn(),
  noteReached: vi.fn(() => false),
}))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.crumb }))
vi.mock('@/lib/ui/safe-refresh', () => ({ noteServerReached: m.noteReached }))

import { useBulkUndoRunner } from '../useBulkUndoRunner'
import { BULK_UNDO_BUSY_MESSAGE, BULK_UNDO_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const undo = vi.fn()
const undoWithoutStore = vi.fn()
const refresh = vi.fn()
const safeRefresh = vi.fn()
const REJECTED = 'Undo failed — check your connection and try again. The reassignment may already be undone.'

function Harness({ successText }: { successText?: string }) {
  const { runUndo, dialog: undoDialog } = useBulkUndoRunner({
    breadcrumbKey: 'test:undo', undo, undoWithoutStore, successText, rejectedText: REJECTED, refresh, safeRefresh,
  })
  return (<><button type="button" onClick={() => { void runUndo('TOK') }}>go</button>{undoDialog}</>)
}

const KEPT = { ok: true, undone: 2, keptClosed: { token: 'KEPT-TOK', count: 1 } }
const m_info = () => (m.toast as unknown as { info: ReturnType<typeof vi.fn> }).info
const toastAction = () => (m.toast.warning.mock.calls[0][1] as { action: { label: string; onClick: () => void } }).action

async function undoThenOpenDialog() {
  undo.mockResolvedValue(KEPT)
  render(<Harness successText="Reassignment undone" />)
  fireEvent.click(screen.getByText('go'))
  await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
  toastAction().onClick()
  await dialog()
}

beforeEach(() => {
  vi.resetAllMocks()
  m.noteReached.mockReturnValue(false)
})

describe('useBulkUndoRunner', () => {
  it('a clean undo: success toast + one refresh, no warning, no dialog', async () => {
    undo.mockResolvedValue({ ok: true, undone: 3 })
    render(<Harness successText="Reassignment undone" />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(m.toast.success).toHaveBeenCalledWith('Reassignment undone')
    expect(m.toast.warning).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(undoWithoutStore).not.toHaveBeenCalled()
  })

  it('a refusal: the toast says "N undone, M kept because the old store has closed" with the Undo without a store action; the flag action is NOT called', async () => {
    undo.mockResolvedValue(KEPT)
    render(<Harness />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    expect(m.toast.warning.mock.calls[0][0]).toBe('2 undone, 1 kept because the old store has closed')
    expect(toastAction().label).toBe('Undo without a store')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(undoWithoutStore).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('the toast action opens the confirm (title + label); Escape and Cancel close it without ever calling the unassign action', async () => {
    await undoThenOpenDialog()
    expect(await dialogBtn('Undo without a store')).toBeTruthy()
    expect((await dialog()).textContent).toContain('Undo without a store?')
    fireEvent.keyDown(await dialog(), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    toastAction().onClick()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(undoWithoutStore).not.toHaveBeenCalled()
  })

  it('confirm sends ONLY the refused token, once even on a double click; success toast, one refresh, dialog closed', async () => {
    const d = deferred<{ ok: boolean; unassigned: number }>()
    undoWithoutStore.mockReturnValue(d.promise)
    await undoThenOpenDialog()
    refresh.mockClear()
    const confirm = await dialogBtn('Undo without a store')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(undoWithoutStore).toHaveBeenCalledTimes(1)
    expect(undoWithoutStore).toHaveBeenCalledWith('KEPT-TOK')
    d.resolve({ ok: true, unassigned: 1 })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(m.toast.success).toHaveBeenCalledWith('1 guard restored without a store — reassign them.', expect.anything())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('R1-F4: the confirm counts only the guards left WITHOUT a store as store-less; the rest went back to their reopened store', async () => {
    undoWithoutStore.mockResolvedValue({ ok: true, undone: 3, unassigned: 2 })
    await undoThenOpenDialog()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledTimes(1))
    expect(m.toast.success.mock.calls[0][0]).toBe('2 guards restored without a store — reassign them. 1 guard went back to their store.')
  })

  it('R1-F4: the store reopened between the two clicks (undone, none unassigned): no "without a store" claim', async () => {
    undoWithoutStore.mockResolvedValue({ ok: true, undone: 2 })
    await undoThenOpenDialog()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledTimes(1))
    expect(m.toast.success.mock.calls[0][0]).toBe('2 guards undone and back on their store (it has reopened).')
    expect(m.toast.success.mock.calls[0][0]).not.toContain('without a store')
  })

  it('R1-F4: nothing undone (the rows are no longer undoable): no success toast, an info line, still ONE refresh', async () => {
    undoWithoutStore.mockResolvedValue({ ok: true, undone: 0 })
    await undoThenOpenDialog()
    refresh.mockClear()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(m_info()).toHaveBeenCalledTimes(1))
    expect(m_info().mock.calls[0][0]).toContain('Nothing was undone')
    expect(m.toast.success).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a busy store (55P03 text) keeps the dialog open for a retry, shows the fixed text, and refreshes nothing', async () => {
    undoWithoutStore.mockResolvedValueOnce({ ok: false, error: BULK_UNDO_BUSY_MESSAGE }).mockResolvedValueOnce({ ok: true, unassigned: 1 })
    await undoThenOpenDialog()
    refresh.mockClear()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(BULK_UNDO_BUSY_MESSAGE))
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(undoWithoutStore).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('the 55000 reload text: shown as is, breadcrumb, ONE safe refresh, dialog closes', async () => {
    undoWithoutStore.mockResolvedValue({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    await undoThenOpenDialog()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(m.toast.error).toHaveBeenCalledWith(BULK_UNDO_FAILED_MESSAGE)
    expect(m.crumb).toHaveBeenCalledWith('action.rejected', 'test:undo')
    expect(refresh).toHaveBeenCalledTimes(1) // only the first undo's repaint
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a rejected confirm: fixed text (never the exception text), breadcrumb, one safe refresh', async () => {
    undoWithoutStore.mockRejectedValue(new Error('socket hang up'))
    await undoThenOpenDialog()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(m.toast.error).toHaveBeenCalledWith(REJECTED)
    expect(JSON.stringify(m.toast.error.mock.calls)).not.toContain('socket hang up')
    expect(m.crumb).toHaveBeenCalledWith('action.rejected', 'test:undo')
  })
})

// Expired-licence duty block (rev 5 F2, O8): rows skipped as `licence_blocked` are re-run with ONE batch reason, only after the user asks.
describe('useBulkUndoRunner: licence_blocked rows (Undo with a reason)', () => {
  const BLOCKED = { ok: true, undone: 2, licenceBlocked: { token: 'LIC-TOK', count: 1 } }

  it('toasts the skipped rows (never counted as undone) with an "Undo with a reason" action; the reason re-runs ONLY the skipped token once [re-running undone rows; a skip read as success]', async () => {
    undo.mockResolvedValueOnce(BLOCKED).mockResolvedValueOnce({ ok: true, undone: 1 })
    render(<Harness />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    expect(m.toast.warning.mock.calls[0][0]).toBe(
      "2 undone, 1 left as it is: the person's security licence is expired and the undo cannot be proven. A Deployment editor can undo them by giving a reason.",
    )
    expect(m.toast.success).not.toHaveBeenCalled()
    toastAction().onClick()
    await dialog()
    expect(undo).toHaveBeenCalledTimes(1) // nothing re-runs until the reason is confirmed
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: '  renewal filed  ' } })
    fireEvent.click(await dialogBtn('Undo with this reason'))
    await waitFor(() => expect(undo).toHaveBeenCalledTimes(2))
    expect(undo).toHaveBeenLastCalledWith('LIC-TOK', 'renewal filed')
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledWith('1 undone with your reason.', expect.anything()))
  })

  it('a refused re-run (the database turned the reason down) keeps the box open and still leaves the rows skipped [a refusal reported as success]', async () => {
    undo.mockResolvedValueOnce(BLOCKED).mockResolvedValueOnce({ ok: true, undone: 0, licenceBlocked: { token: 'LIC-TOK', count: 1 } })
    render(<Harness />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    toastAction().onClick()
    await dialog()
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: 'x' } })
    fireEvent.click(await dialogBtn('Undo with this reason'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(2))
    expect(m.toast.warning.mock.calls[1][0]).toContain('still left as they are')
    expect(m.toast.success).not.toHaveBeenCalled()
  })
})

// #1752: rows skipped because the guard moved on (or the record was edited) are said out loud; they never show the success toast.
describe('useBulkUndoRunner: guard_moved rows (#1752)', () => {
  const MOVED = 'the guard has moved on or the movement was edited since — undo them one at a time'

  // Failure caught: only closed-store / licence skips surfaced, so an all-skipped batch showed "Reassignment undone" for guards left untouched.
  it('all rows skipped: a warning, no success toast, still one repaint', async () => {
    undo.mockResolvedValue({ ok: true, undone: 0, keptMovedOn: 2 })
    render(<Harness successText="Reassignment undone" />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    expect(m.toast.warning.mock.calls[0][0]).toBe(`2 not undone: ${MOVED}`)
    expect(m.toast.success).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught (#213): a held (provenance_unverified) skip showed the generic "undo them one at a time" advice, which the single undo refuses too.
  it('a held skip names the hold and shows no one-at-a-time advice', async () => {
    undo.mockResolvedValue({ ok: true, undone: 0, keptMovedOn: 2, keptReasons: { provenance_unverified: 2 } })
    render(<Harness successText="Reassignment undone" />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    const text = m.toast.warning.mock.calls[0][0] as string
    expect(text).toContain('held for a super-admin check')
    expect(text).not.toContain('one at a time')
    expect(m.toast.success).not.toHaveBeenCalled()
  })

  it('mixed: the undone count leads, the warning follows, no success toast', async () => {
    undo.mockResolvedValue({ ok: true, undone: 3, keptMovedOn: 1 })
    render(<Harness successText="Reassignment undone" />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    expect(m.toast.warning.mock.calls[0][0]).toBe(`3 undone. 1 not undone: ${MOVED}`)
    expect(m.toast.success).not.toHaveBeenCalled()
  })

  it('a closed-store row alongside keeps its Undo without a store action next to the moved-on warning', async () => {
    undo.mockResolvedValue({ ok: true, undone: 1, keptClosed: { token: 'KEPT-TOK', count: 1 }, keptMovedOn: 1 })
    render(<Harness />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(2))
    const labels = m.toast.warning.mock.calls.map((c) => (c[1] as { action?: { label: string } } | undefined)?.action?.label)
    expect(labels).toContain('Undo without a store')
  })

  // Failure caught: the confirm retries ignored keptMovedOn, so a row that moved on while the box was open was reported as done.
  it('the "Undo without a store" confirm reports a moved-on row too', async () => {
    undoWithoutStore.mockResolvedValue({ ok: true, undone: 0, keptMovedOn: 1 })
    await undoThenOpenDialog()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(m.toast.warning.mock.calls.some((c) => c[0] === `1 not undone: ${MOVED}`)).toBe(true))
    expect(m.toast.success).not.toHaveBeenCalled()
  })

  it('the licence-reason retry reports a moved-on row and shows no "0 undone" success', async () => {
    undo.mockResolvedValueOnce({ ok: true, undone: 2, licenceBlocked: { token: 'LIC-TOK', count: 1 } }).mockResolvedValueOnce({ ok: true, undone: 0, keptMovedOn: 1 })
    render(<Harness />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(1))
    toastAction().onClick()
    await dialog()
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: 'renewal filed' } })
    fireEvent.click(await dialogBtn('Undo with this reason'))
    await waitFor(() => expect(m.toast.warning.mock.calls.some((c) => c[0] === `1 not undone: ${MOVED}`)).toBe(true))
    expect(m.toast.success).not.toHaveBeenCalled()
  })
})

// R1-B4. The database skips store_closed and licence_blocked rows independently, so one batch can need both answers.
describe('useBulkUndoRunner: a batch with both closed-store and licence-blocked rows', () => {
  const MIXED = { ok: true, undone: 2, keptClosed: { token: 'KEPT-TOK', count: 1 }, licenceBlocked: { token: 'LIC-TOK', count: 1 } }
  const action = (call: number) => (m.toast.warning.mock.calls[call][1] as { action: { label: string; onClick: () => void } }).action

  // Failure caught: the if / else-if offered only the licence action, so the closed-store rows got no toast and no "Undo without a store" (reported as complete when not).
  it('offers BOTH actions, each with its own token', async () => {
    undo.mockResolvedValue(MIXED)
    render(<Harness />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(2))
    expect(action(0).label).toBe('Undo with a reason')
    expect(action(1).label).toBe('Undo without a store')
    action(1).onClick()
    undoWithoutStore.mockResolvedValue({ ok: true, undone: 1, unassigned: 1 })
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(undoWithoutStore).toHaveBeenCalledWith('KEPT-TOK'))
  })

  // Failure caught: a row needing both answers dead-ended: "Undo without a store" ignored its licence refusal, and the reason retry re-ran WITHOUT the
  // unassign flag, so the row came back as store_closed again.
  it('a licence refusal out of "Undo without a store" is offered, and its reason retry keeps the without-store flag', async () => {
    undo.mockResolvedValue(KEPT)
    undoWithoutStore
      .mockResolvedValueOnce({ ok: true, undone: 0, licenceBlocked: { token: 'LIC-TOK', count: 1 } })
      .mockResolvedValueOnce({ ok: true, undone: 1, unassigned: 1 })
    await undoThenOpenDialog()
    fireEvent.click(await dialogBtn('Undo without a store'))
    await waitFor(() => expect(m.toast.warning).toHaveBeenCalledTimes(2))
    expect(action(1).label).toBe('Undo with a reason')
    action(1).onClick()
    await waitFor(() => expect(screen.getByLabelText('Reason for override')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Reason for override'), { target: { value: 'renewal filed' } })
    fireEvent.click(await dialogBtn('Undo with this reason'))
    await waitFor(() => expect(undoWithoutStore).toHaveBeenCalledTimes(2))
    expect(undoWithoutStore).toHaveBeenLastCalledWith('LIC-TOK', 'renewal filed')
    expect(undo).toHaveBeenCalledTimes(1)
  })
})
