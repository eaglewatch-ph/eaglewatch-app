import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'

// The Undo actions no longer revalidatePath (undoBulkResolveDrift since the
// first sweep, undoMatchIdofHours + its restoreIdofHours now), so the modal's
// toast-layer handlers own the ONE repaint per click. Each undo loops per item
// and may have restored some before the call rejects, so refresh on success,
// partial failure and rejection; skip it only for a top-level refusal (nothing
// restored). The modal is gone by the time the toast is clicked in production,
// so the rejection message goes to a toast, not inline.
const { bulk, undoIdof, undoWindow, refresh, push, toast } = vi.hoisted(() => ({
  bulk: vi.fn(), undoIdof: vi.fn(), undoWindow: vi.fn(), refresh: vi.fn(), push: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2027-01-15' }))
vi.mock('../bulk-drift-actions', () => ({
  bulkResolveDrift: bulk, undoBulkResolveDrift: undoWindow, undoMatchIdofHours: undoIdof,
}))

import { BulkResolveDriftBanner, ResolveDriftRowButton } from '../BulkResolveDrift'
import type { DriftingStore } from '../duty-utils'

const store: DriftingStore = {
  detachmentId: 'det-1', name: 'Store A', shift: 'ds', windowStart: '08:00', windowHours: 12, idofHours: 8,
  idofRates: [8], canReshapeWindow: true, idofRows: [{ id: 'i1', idofNumber: 'N1', currentHours: 8, hours: 8, startDate: '2026-01-01', endDate: null, bothShifts: false }],
}

type ToastOpts = { action: { onClick: () => void } }

// Resolve in the given direction, then walk the toasts to the undo handler and
// return a runner that fires it. Clears the refresh spy so only the undo's
// repaint is counted.
async function reachUndo(direction: 'window' | 'idof') {
  const written = { detachmentId: 'det-1', shift: 'ds', undo: { changedAt: 'x', lines: [{ id: 'i1', new_id: 'i2', old_hours: 8 }] } }
  bulk.mockResolvedValue({ ok: true, updated: 1, failed: [], ...(direction === 'idof' ? { undo: [written] } : {}) })
  const view = render(<ResolveDriftRowButton store={store} />)
  fireEvent.click(screen.getByRole('button', { name: /Resolve drift for Store A/ }))
  if (direction === 'idof') {
    fireEvent.click(screen.getByRole('radio', { name: /Trust duty windows/ }))
    fireEvent.change(screen.getByLabelText('New hours start on'), { target: { value: '2027-01-01' } })
  }
  fireEvent.click(screen.getByRole('button', { name: direction === 'idof' ? 'Update 1 signed IDOF' : 'Resolve 1' }))
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  const success = (toast.success.mock.calls[0][1] as ToastOpts).action
  refresh.mockClear()
  const undo = () => {
    success.onClick()
    if (direction === 'idof') (toast.warning.mock.calls[0][1] as ToastOpts).action.onClick() // confirm step
  }
  // `unmount`: removes the resolver the way the banner does once the drift clears, leaving the toast's Undo callback behind.
  return Object.assign(undo, { unmount: view.unmount })
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('doUndoIdof — refresh on every path', () => {
  it('ok → success toast + refresh x1', async () => {
    const undo = await reachUndo('idof')
    undoIdof.mockResolvedValue({ ok: true, reverted: 1, failed: [] })
    undo()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored 1 shift'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('partial (1 restored, 1 failed) → warning toast says the list was refreshed + refresh x1', async () => {
    const undo = await reachUndo('idof')
    undoIdof.mockResolvedValue({ ok: true, reverted: 1, failed: [{ detachmentId: 'd2', shift: 'ns', error: 'x' }] })
    undo()
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Restored 1 shift, 1 failed. The list has been refreshed.'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects (connection dropped mid-restore) → message + refresh x1', async () => {
    const undo = await reachUndo('idof')
    undoIdof.mockRejectedValue(new Error('network drop'))
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undo failed — check your connection and try again. Some shifts may already be restored. The list has been refreshed.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable → message, connection toast, no refresh', async () => {
    const undo = await reachUndo('idof')
    ping.setReachable(false)
    undoIdof.mockRejectedValue(new Error('network drop'))
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undo failed — check your connection and try again. Some shifts may already be restored.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('The list has been refreshed'))
  })

  it('top-level refusal (nothing restored) → error toast, refresh x0', async () => {
    const undo = await reachUndo('idof')
    undoIdof.mockResolvedValue({ error: 'You do not have permission to undo.' })
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not have permission to undo.'))
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('the Undo question', () => {
  // Failure caught: the question names more signed records than were rewritten (unchanged rows, a record shared by day and night counted
  // twice, or the rows of a shift that did not go through).
  it('counts each rewritten record once, over the shifts that went through', async () => {
    const row = (id: string, currentHours: number) => ({ id, idofNumber: null, currentHours, hours: currentHours, startDate: '2026-01-01', endDate: null, bothShifts: false })
    const undo = [{ detachmentId: 'det-1', shift: 'ds', undo: { changedAt: 'x', lines: [{ id: 'i1', new_id: 'i1-new', old_hours: 8 }] } }]
    bulk.mockResolvedValue({ ok: true, updated: 2, failed: [{ detachmentId: 'det-2', shift: 'ds', error: 'x' }], undo })
    render(<BulkResolveDriftBanner clientLabel="Client A" stores={[
      { ...store, idofRows: [row('i1', 8), row('i2', 12)] },
      { ...store, shift: 'ns', idofRows: [row('i1', 8)] },
      { ...store, detachmentId: 'det-2', name: 'Store B', idofRows: [row('i3', 8)] },
    ]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve all drift' }))
    fireEvent.click(screen.getByRole('radio', { name: /Trust duty windows/ }))
    fireEvent.change(screen.getByLabelText('New hours start on'), { target: { value: '2027-01-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update 2 signed IDOFs' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    ;(toast.success.mock.calls[0][1] as ToastOpts).action.onClick()
    expect(toast.warning.mock.calls[0][0]).toBe('Undo — restore 1 signed IDOF record?')
  })
})

describe('doUndoWindow — refresh on every path', () => {
  it('ok → success toast + refresh x1', async () => {
    const undo = await reachUndo('window')
    undoWindow.mockResolvedValue({ ok: true, reverted: 1 })
    undo()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Reverted 1 shift'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects (connection dropped mid-restore) → message + refresh x1', async () => {
    const undo = await reachUndo('window')
    undoWindow.mockRejectedValue(new Error('network drop'))
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undo failed — check your connection and try again. Some shifts may already be restored. The list has been refreshed.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a refusal after an unreachable rejection still runs the refresh the rejected undo left owed', async () => {
    const undo = await reachUndo('window')
    ping.setReachable(false)
    undoWindow.mockRejectedValueOnce(new Error('network drop'))
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    undoWindow.mockResolvedValueOnce({ error: 'Nothing to undo.' })
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nothing to undo.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('top-level refusal → error toast, refresh x0', async () => {
    const undo = await reachUndo('window')
    undoWindow.mockResolvedValue({ error: 'Nothing to undo.' })
    undo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nothing to undo.'))
    expect(refresh).not.toHaveBeenCalled()
  })
})

// In production the resolver is gone by the time Undo is clicked (the banner re-renders to null once drift clears), so the undo's safeRefresh runs on
// an UNMOUNTED hook instance: it returns 'cancelled' at once and hands the owed refresh to the always-mounted SafeRefreshSettler (lib/ui/safe-refresh.ts).
describe('undo after the resolver unmounted (SafeRefreshSettler mounted)', () => {
  for (const direction of ['window', 'idof'] as const) {
    it(`${direction}: a rejected undo with the server unreachable does not refresh; on recovery the settler refreshes exactly once`, async () => {
      render(<SafeRefreshSettler />)
      const undo = await reachUndo(direction)
      undo.unmount()
      ping.setReachable(false)
      if (direction === 'idof') undoIdof.mockRejectedValue(new Error('network drop'))
      else undoWindow.mockRejectedValue(new Error('network drop'))
      undo()
      // The dead instance reports 'cancelled', so the toast carries no "refreshed" sentence.
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undo failed — check your connection and try again. Some shifts may already be restored.'))
      await settleProbes()
      expect(refresh).not.toHaveBeenCalled() // unreachable: the settler's probe failed, nothing refreshed
      expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('The list has been refreshed'))
      ping.setReachable(true)
      await act(async () => { window.dispatchEvent(new Event('online')) })
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      // settled: a second trigger refreshes nothing more
      await act(async () => { window.dispatchEvent(new Event('online')) })
      await settleProbes()
      expect(refresh).toHaveBeenCalledTimes(1)
    })
  }
})
