import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

const refresh = vi.fn()
const undoAction = vi.fn()
const fetchChanges = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/app/dashboard/admin/master-lists/store-types/actions', () => ({
  undoStoreTypeChange: (...a: unknown[]) => undoAction(...a),
  fetchStoreTypeChanges: (...a: unknown[]) => fetchChanges(...a),
}))
import StoreTypesRecentChanges from '@/app/dashboard/admin/master-lists/store-types/StoreTypesRecentChanges'
import type { ChangeRow } from '@/lib/option-lists/types'

// The refresh after an undo is a probed useSafeRefresh (h34): the server answers the ping, then router.refresh() runs.
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
const change: ChangeRow = {
  id: 41, action: 'merge', fromLabel: 'Mall', toLabel: 'Mall Branch', actorName: 'Admin', totalAffected: 2,
  createdAt: '2026-10-08T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null,
}
beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  fetchChanges.mockResolvedValue({ ok: true, changes: [change] })
})

async function clickUndo() {
  fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
  const dlg = await screen.findByRole('dialog', { name: 'Recent changes to store types' })
  fireEvent.click(await within(dlg).findByRole('button', { name: 'Undo: Merged “Mall” into “Mall Branch”' }))
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
}

describe('StoreTypesRecentChanges', () => {
  it('opens the store-type history with the merge-only description', async () => {
    render(<StoreTypesRecentChanges />)
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: 'Recent changes to store types' })
    expect(within(dlg).getByText('Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.')).toBeTruthy()
    expect(await within(dlg).findByText('Merged “Mall” into “Mall Branch”')).toBeTruthy()
    expect(fetchChanges).toHaveBeenCalled()
  })

  it('an undo success toasts, refreshes once (probed), and undoes by change id', async () => {
    undoAction.mockResolvedValue({ ok: true, action: 'merge', fromLabel: 'Mall', toLabel: 'Mall Branch', optionId: 'b', sourceId: 'a', restored: 2, skipped: 0, restoredIds: {} })
    render(<StoreTypesRecentChanges />)
    await clickUndo()
    await waitFor(() => expect(undoAction).toHaveBeenCalledWith(41))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Undone — restored 2 records.')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('an undo failure toasts the error and does NOT refresh', async () => {
    undoAction.mockResolvedValue({ ok: false, error: 'A newer change (#42) to this entry must be undone first.' })
    render(<StoreTypesRecentChanges />)
    await clickUndo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('A newer change (#42) to this entry must be undone first.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('an undo that REJECTS (stale deploy, network) toasts and does not refresh, without throwing', async () => {
    undoAction.mockRejectedValue(new Error('network'))
    render(<StoreTypesRecentChanges />)
    await clickUndo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t undo — try again.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
