import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { deferred } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

// bulkResolveDrift (and the matchIdofHours / saveDutyShift it loops) no longer
// revalidatePath — the modal's router.refresh() is the ONLY repaint, so it must
// fire on every path where the action may already have written: success, a
// partial failure, and a REJECTED call (the loop may have written items before
// the connection dropped). A top-level refusal wrote nothing: no refresh.
// Exactly one refresh per click.
const { bulk, refresh, push, toast } = vi.hoisted(() => ({
  bulk: vi.fn(), refresh: vi.fn(), push: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2027-01-15' }))
vi.mock('../bulk-drift-actions', () => ({
  bulkResolveDrift: bulk,
  undoBulkResolveDrift: vi.fn(),
  undoMatchIdofHours: vi.fn(),
}))

import { BulkResolveDriftBanner, ResolveDriftRowButton } from '../BulkResolveDrift'
import type { DriftingStore } from '../duty-utils'

const store: DriftingStore = {
  detachmentId: 'det-1', name: 'Store A', shift: 'ds', windowStart: '08:00', windowHours: 12, idofHours: 8,
  idofRates: [8], canReshapeWindow: true, idofRows: [{ id: 'i1', idofNumber: 'N1', currentHours: 8, hours: 8, startDate: '2026-01-01', endDate: null, bothShifts: false }],
}

function openModal() {
  render(<ResolveDriftRowButton store={store} />)
  fireEvent.click(screen.getByRole('button', { name: /Resolve drift for Store A/ }))
}
const pickDate = () => fireEvent.change(screen.getByLabelText('New hours start on'), { target: { value: '2027-01-01' } })
const clickResolve = () => fireEvent.click(screen.getByRole('button', { name: 'Resolve 1' }))
// The transition is over once the label is back to "Resolve 1" (or the result line is up).
const settled = () => waitFor(() => expect(screen.queryByText('Resolving…')).toBeNull())

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('BulkResolveDriftModal — refresh on every path', () => {
  it('window direction, all resolved → refresh x1', async () => {
    bulk.mockResolvedValue({ ok: true, updated: 1, failed: [] })
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByText('Updated 1 shift.')).toBeTruthy())
    await settled()
    expect(bulk).toHaveBeenCalledWith(expect.objectContaining({ direction: 'window' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('idof direction, all resolved → refresh x1', async () => {
    bulk.mockResolvedValue({ ok: true, updated: 1, failed: [] })
    openModal()
    fireEvent.click(screen.getByRole('radio', { name: /Trust duty windows/ }))
    pickDate()
    fireEvent.click(screen.getByRole('button', { name: 'Update 1 signed IDOF' }))
    await waitFor(() => expect(screen.getByText('Updated 1 shift.')).toBeTruthy())
    await settled()
    expect(bulk).toHaveBeenCalledWith(expect.objectContaining({ direction: 'idof' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the confirm button claims more signed records will be rewritten than the server writes.
  it('idof direction counts only the rows not already at the window hours', () => {
    render(<ResolveDriftRowButton store={{
      ...store, idofRates: [8, 12], canReshapeWindow: false,
      idofRows: [store.idofRows[0], { ...store.idofRows[0], id: 'i2', idofNumber: 'N2', currentHours: 12, hours: 12 }],
    }} />)
    fireEvent.click(screen.getByRole('button', { name: /Resolve drift for Store A/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Trust duty windows/ }))
    pickDate()
    expect(screen.getByRole('button', { name: 'Update 1 signed IDOF' })).toBeEnabled()
  })

  // Failure caught: one record serving both shifts is announced as two signed records.
  it('idof direction counts a row shared by the day and night shift once', () => {
    render(<BulkResolveDriftBanner clientLabel="Client A" stores={[store, { ...store, shift: 'ns' }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve all drift' }))
    fireEvent.click(screen.getByRole('radio', { name: /Trust duty windows/ }))
    pickDate()
    expect(screen.getByRole('button', { name: 'Update 1 signed IDOF' })).toBeEnabled()
  })

  it('partial failure (updated 1, failed 1) → message + refresh x1', async () => {
    bulk.mockResolvedValue({ ok: true, updated: 1, failed: [{ detachmentId: 'det-2', shift: 'ns', error: 'x' }] })
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByText('Updated 1 shift. 1 failed.')).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('every item failed (updated 0) → refresh x1', async () => {
    bulk.mockResolvedValue({ ok: true, updated: 0, failed: [{ detachmentId: 'det-1', shift: 'ds', error: 'x' }] })
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByText('Updated 0 shifts. 1 failed.')).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects (connection dropped mid-batch) → error shown + refresh x1', async () => {
    bulk.mockRejectedValue(new Error('network drop'))
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByText(/Resolve failed — check your connection and try again\. Some shifts may already be updated\. The list has been refreshed\./)).toBeTruthy())
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // the modal is usable again (not stuck on "Resolving…")
    expect(screen.getByRole('button', { name: 'Resolve 1' })).toBeEnabled()
  })

  it('rejects with the server unreachable → error stays inline, connection toast, no refresh, modal usable again', async () => {
    ping.setReachable(false)
    bulk.mockRejectedValue(new Error('network drop'))
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByText(/Resolve failed — check your connection and try again\./)).toBeTruthy())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText(/The list has been refreshed/)).toBeNull() // nothing was refreshed: do not claim it
    expect(screen.getByRole('button', { name: 'Resolve 1' })).toBeEnabled()
  })

  it('a top-level refusal after an unreachable rejection still runs the refresh the rejected batch left owed', async () => {
    ping.setReachable(false)
    bulk.mockRejectedValueOnce(new Error('network drop'))
    openModal(); clickResolve()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    bulk.mockResolvedValueOnce({ error: 'You do not have permission to resolve drift in bulk.' })
    clickResolve()
    await waitFor(() => expect(screen.getByText('You do not have permission to resolve drift in bulk.')).toBeTruthy())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Failure caught: the window is dismissed mid-write, so a failure has nowhere to show and the list looks untouched.
  it('Cancel and Escape do nothing while the batch is running', async () => {
    const d = deferred<{ error: string }>()
    bulk.mockReturnValue(d.promise)
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resolving…' })).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await act(async () => { d.resolve({ error: 'refused' }) }) // a transition left open would hold every later test's buttons
  })

  // Failure caught: a screen reader hears unnamed checkboxes, so the wrong store's signed records get rewritten.
  it('each row checkbox is named by its branch and shift', () => {
    openModal()
    expect(screen.getByRole('checkbox', { name: 'Include Store A, day shift' })).toBeChecked()
  })

  it('top-level refusal (nothing written) → error shown, refresh x0', async () => {
    bulk.mockResolvedValue({ error: 'You do not have permission to resolve drift in bulk.' })
    openModal(); clickResolve()
    await waitFor(() => expect(screen.getByText('You do not have permission to resolve drift in bulk.')).toBeTruthy())
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
