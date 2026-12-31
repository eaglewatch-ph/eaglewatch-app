import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// EditShiftTimesModal saves via saveDutyShift, then router.refresh()es and closes.
// The action would otherwise revalidatePath as well (two renders per click), so the
// modal passes { revalidate: false } and its refresh is the ONE repaint. saveDutyShift
// is a single write, but a rejection can follow a committed write (response lost), so the
// error path repaints too — exactly one refresh per click on every path.
const { saveDutyShift, refresh, push, breadcrumb } = vi.hoisted(() => ({ saveDutyShift: vi.fn(), refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import EditShiftTimesModal from '../EditShiftTimesModal'
import { clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

function renderModal(extra: { onClose?: () => void; onSaved?: () => void } = {}) {
  const onClose = extra.onClose ?? vi.fn()
  render(
    <EditShiftTimesModal
      detachmentId="det-1"
      detachmentName="Store A"
      shift="ds"
      currentStart="08:00:00"
      currentEnd="20:00:00"
      onClose={onClose}
      onSaved={extra.onSaved}
    />,
  )
  return onClose
}
// Save is disabled until the form is dirty — nudge the end time.
async function dirtyAndSave() {
  const end = await screen.findByDisplayValue('20:00')
  fireEvent.change(end, { target: { value: '19:00' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('EditShiftTimesModal — save', () => {
  it('success: passes { revalidate: false }, refreshes x1, then closes', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    const onSaved = vi.fn()
    const onClose = renderModal({ onSaved })
    await dirtyAndSave()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(saveDutyShift).toHaveBeenCalledTimes(1)
    expect(saveDutyShift).toHaveBeenCalledWith('det-1', 'ds', '08:00', '19:00', { revalidate: false })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  // saveDutyShift is Promise<void> and THROWS on every failure (gate denials included), and
  // production redacts a thrown server-action message — so every failure shows the fixed text.
  it('rejection (response may follow a committed write) → fixed message (never the raw one), breadcrumb, refresh x1, stays open', async () => {
    saveDutyShift.mockRejectedValue(new Error('Forbidden: this detachment is not in your scope.'))
    const onClose = renderModal()
    await dirtyAndSave()
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText(/Forbidden: this detachment/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'edit-shift-times:save')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('rejection with the server unreachable (h34): the fixed message stays open, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    saveDutyShift.mockRejectedValue(new Error('Forbidden: this detachment is not in your scope.'))
    const onClose = renderModal()
    await dirtyAndSave()
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })
})

// A throw in the PARENT's onSaved comes after a completed save. It must not read as a failed save: no "Save
// failed", no breadcrumb, and still exactly one refresh (the modal's own repaint) and a close. The try wraps
// ONLY the action await — the same pattern as MovementPanel (components/quick-file/MovementPanel.tsx).
describe('EditShiftTimesModal — a throw after a successful save is not a failed save', () => {
  const realListeners = process.listeners('unhandledRejection')
  const EXPECTED = 'parent blew up'
  const thrown: unknown[] = []
  const prevented: boolean[] = []
  const isExpected = (e: unknown) => e instanceof Error && e.message === EXPECTED
  // The stray throw reaches us as a window 'error' event (a throw inside startTransition's async callback is
  // re-reported by React) or as an unhandled rejection. Only THIS test's own error is swallowed.
  const onWindowError = (e: ErrorEvent) => {
    if (isExpected(e.error)) { e.preventDefault(); thrown.push(e.error); prevented.push(e.defaultPrevented) }
  }
  const onRejection = (reason: unknown, promise: Promise<unknown>) => {
    if (isExpected(reason)) thrown.push(reason)
    else for (const l of realListeners) (l as (r: unknown, p: Promise<unknown>) => void)(reason, promise)
  }
  beforeEach(() => {
    thrown.length = 0
    prevented.length = 0
    window.addEventListener('error', onWindowError)
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', onRejection)
  })
  afterEach(() => {
    window.removeEventListener('error', onWindowError)
    process.removeAllListeners('unhandledRejection')
    for (const l of realListeners) process.on('unhandledRejection', l as never)
  })

  it('onSaved throws after a good save → no "Save failed", no breadcrumb, refresh x1, still closes, the throw is not hidden', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    const onSaved = vi.fn(() => { throw new Error(EXPECTED) })
    const onClose = renderModal({ onSaved })
    await dirtyAndSave()
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    // WAIT for the throw to be observed — never a fixed settle, and never inside act(). React re-throws the failed
    // transition as a RENDER error of this component once its scheduler task runs. Outside act() that is reported as
    // a window 'error' event (our listener). Inside an act() scope it is instead queued and re-thrown by act()
    // itself, past the listeners — so a fixed `await act(setTimeout 0)` failed ~3 runs in 8 with the expected error
    // itself, depending on whether the scheduler task ran before or inside that act scope. waitFor is not an act scope.
    await waitFor(() => expect(thrown.some(isExpected)).toBe(true))
    // Non-vacuous: the parent's throw really happened and was caught by one of the two listeners.
    expect(thrown.some(isExpected)).toBe(true)
    expect(prevented.every(Boolean)).toBe(true)
    expect(screen.queryByText(/Save failed/)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(saveDutyShift).toHaveBeenCalledTimes(1)
  })
})

describe('EditShiftTimesModal — the guard order and Clear', () => {
  const night = (props: { layout?: 'phone' | 'laptop' } = {}) => render(
    <EditShiftTimesModal detachmentId="det-1" detachmentName="Store A" shift="ns" currentStart="19:00:00" currentEnd="07:00:00" orderHours={12} onClose={vi.fn()} {...props} />,
  )

  // FAILS IF a window across midnight is measured as anything but 12 h, or a difference from the order blocks the save.
  it('measures across midnight, warns when it differs, and still saves', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    night({ layout: 'phone' })
    expect(screen.getByText('These hours are 12 h.')).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.change(screen.getByDisplayValue('07:00'), { target: { value: '05:00' } })
    expect(screen.getByRole('status').textContent).toBe('These hours are 10 h, the order says 12 h. You can still save.')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saveDutyShift).toHaveBeenCalledWith('det-1', 'ns', '19:00', '05:00', { revalidate: false }))
  })

  // FAILS IF Enter on Clear or Cancel saves the typed hours instead of doing what the button says.
  it('Enter saves only from a time input', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    night()
    const end = screen.getByDisplayValue('07:00')
    fireEvent.change(end, { target: { value: '05:00' } })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Clear' }), { key: 'Enter' })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter' })
    expect(saveDutyShift).not.toHaveBeenCalled()
    fireEvent.keyDown(end, { key: 'Enter' })
    await waitFor(() => expect(saveDutyShift).toHaveBeenCalledTimes(1))
    expect(saveDutyShift).toHaveBeenCalledWith('det-1', 'ns', '19:00', '05:00', { revalidate: false })
  })

  // FAILS IF Clear wipes a store's hours on one tap, or sends empty strings the database refuses.
  it('Clear asks first, then saves both times as empty', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    night()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(saveDutyShift).not.toHaveBeenCalled()
    await dialog()
    await clickWhenEnabled(confirmBtn('Clear hours'))
    await waitFor(() => expect(saveDutyShift).toHaveBeenCalledWith('det-1', 'ns', null, null, { revalidate: false }))
  })
})
