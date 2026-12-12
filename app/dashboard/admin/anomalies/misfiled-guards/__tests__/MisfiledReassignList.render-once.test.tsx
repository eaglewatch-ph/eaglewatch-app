import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// undoReassignMisfiled no longer revalidatePath; the list's undo toast handler is the repaint owner.
// success x1, returned failure x0 (the atomic undo RPC wrote nothing), rejection = message
// + breadcrumb + refresh x1 (the RPC may have committed with only the response lost).
// onApplied (reassign success, called by the dialog) stays the single success refresh x1.
const { undo, undoWs, refresh, breadcrumb, toastMock, safeRefresh, noteReached } = vi.hoisted(() => ({
  safeRefresh: vi.fn(),
  noteReached: vi.fn(() => false),
  undo: vi.fn(),
  undoWs: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
// h34: the recovery refresh is useSafeRefresh's (probe first), never a bare router.refresh().
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: noteReached }))
vi.mock('../actions', () => ({ undoReassignMisfiled: undo, undoReassignMisfiledWithoutStore: undoWs }))
// A stub dialog hands the list's onApplied a result carrying an undo token.
vi.mock('../ReassignMisfiledDialog', () => ({
  default: ({ onApplied }: { onApplied: (r: unknown) => void }) => (
    <>
      <button type="button" onClick={() => onApplied({ ok: true, applied: 1, undo: { token: 'tok-1', label: 'Reassigned 1' } })}>stub-apply</button>
      <button type="button" onClick={() => onApplied({ ok: true, applied: 1, skipped: [{ id: 'g2', reason: BULK_APPLY_FAILED_MESSAGE }], undo: { token: 'tok-1', label: 'Reassigned 1' } })}>stub-apply-refreshed</button>
    </>
  ),
}))
// The list renders its own table; pin the view and neutralise display prefs / export.
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))
vi.mock('@/lib/use-card-columns', () => ({ useCardColumns: () => [1, vi.fn()], CARD_GRID_CLASS: { 1: '', 2: '', 3: '' } }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import MisfiledReassignList from '../MisfiledReassignList'
import { BULK_APPLY_FAILED_MESSAGE, BULK_UNDO_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const UNDO_MSG = 'Undo failed — check your connection and try again. The reassignment may already be undone.'

beforeEach(() => { vi.clearAllMocks(); noteReached.mockReturnValue(false) })

// Open the dialog stub, apply, then return the undo action the list put on the toast.
function applyAndGetUndo(stub = 'stub-apply') {
  render(
    <MisfiledReassignList
      title="t" filename="f" canReassign
      rows={[{
        id: 'g1', name: 'Guard One', guardCode: 'G-1', homeName: 'Home', actualName: 'Actual', recentSoundoffs: 3,
        lastFiled: '2026-09-30', clientRelation: 'same', homeClient: 'C', actualClient: 'C', moveType: 'Same client', href: '/x',
      }]}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Reassign →' }))
  fireEvent.click(screen.getByText(stub))
  const opts = toastMock.success.mock.calls[0][1] as { action: { onClick: () => Promise<void> } }
  return opts.action.onClick
}

describe('MisfiledReassignList — one render per click', () => {
  it('reassign success: the list onApplied is the only refresh (x1)', () => {
    applyAndGetUndo()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('undo success: toast + refresh x1 (on top of the reassign refresh)', async () => {
    undo.mockResolvedValue({ ok: true })
    const onClick = applyAndGetUndo()
    safeRefresh.mockClear()
    await onClick()
    expect(undo).toHaveBeenCalledWith('tok-1')
    expect(toastMock.success).toHaveBeenCalledWith('Reassignment undone')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('undo returned { ok:false } (nothing written): error toast, refresh x0', async () => {
    undo.mockResolvedValue({ ok: false, error: 'Undo token expired' })
    const onClick = applyAndGetUndo()
    safeRefresh.mockClear()
    await onClick()
    expect(toastMock.error).toHaveBeenCalledWith('Undo token expired')
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('undo returned the fixed RPC-failure text: shown as is, breadcrumb x1, ONE safe refresh, bare refresh x0', async () => {
    undo.mockResolvedValue({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    const onClick = applyAndGetUndo()
    refresh.mockClear()
    safeRefresh.mockClear()
    await onClick()
    expect(toastMock.error).toHaveBeenCalledWith(BULK_UNDO_FAILED_MESSAGE)
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-misfiled:undo')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('undo rejects: PR B message (no raw text), breadcrumb, refresh x1, no unhandled rejection', async () => {
    undo.mockRejectedValue(new Error('socket hang up'))
    const onClick = applyAndGetUndo()
    safeRefresh.mockClear()
    await expect(onClick()).resolves.toBeUndefined()
    expect(toastMock.error).toHaveBeenCalledWith(UNDO_MSG)
    expect(JSON.stringify(toastMock.error.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-misfiled:undo')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  // h34 contract (lib/ui/safe-refresh.ts): after the action RETURNS any result call noteServerReached(), so a successful retry clears the
  // connection-lost toast and disarms the online retry; a returned error that finds a recovery refresh owed runs it (one safe refresh).
  it('undo success after a rejection: noteServerReached x1 (clears the toast), the success refresh is the only repaint', async () => {
    undo.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: true })
    const onClick = applyAndGetUndo()
    safeRefresh.mockClear()
    await onClick() // rejection: toast up via the safe refresh, no acknowledgement
    expect(noteReached).not.toHaveBeenCalled()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    await onClick() // the retry returns
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).toHaveBeenCalledTimes(2) // the rejection's recovery refresh + the success repaint
    expect(refresh).not.toHaveBeenCalled() // both repaints go through the safe refresh, never a bare router.refresh()
  })

  it('undo returned error with a recovery refresh owed: ONE safe refresh, no breadcrumb, bare refresh x0', async () => {
    noteReached.mockReturnValue(true)
    undo.mockResolvedValue({ ok: false, error: 'Undo token expired' })
    const onClick = applyAndGetUndo()
    refresh.mockClear()
    safeRefresh.mockClear()
    await onClick()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(toastMock.error).toHaveBeenCalledWith('Undo token expired')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('undo returned error, nothing owed: noteServerReached x1 and no refresh at all', async () => {
    undo.mockResolvedValue({ ok: false, error: 'Undo token expired' })
    const onClick = applyAndGetUndo()
    refresh.mockClear()
    safeRefresh.mockClear()
    await onClick()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the fixed RPC-failure text while a refresh is also owed: still ONE safe refresh', async () => {
    noteReached.mockReturnValue(true)
    undo.mockResolvedValue({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    const onClick = applyAndGetUndo()
    safeRefresh.mockClear()
    await onClick()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledTimes(1)
  })

  it('a failed RPC group in the ok result: the toast is kept and the LIST runs ONE safe refresh (its persistent instance), no bare refresh', () => {
    applyAndGetUndo('stub-apply-refreshed')
    expect(toastMock.success).toHaveBeenCalledTimes(1)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })
})

// 3b-1 B5: a refusal because the old store has closed offers "Undo without a store"; only its confirm sends the unassign request.
describe('MisfiledReassignList — Undo without a store', () => {
  it('the kept-closed toast opens the confirm; Escape sends nothing; confirm sends ONLY the refused token, once (double click)', async () => {
    undo.mockResolvedValue({ ok: true, undone: 2, keptClosed: { token: 'kept-tok', count: 1 } })
    undoWs.mockResolvedValue({ ok: true, unassigned: 1 })
    const onClick = applyAndGetUndo()
    await onClick()
    const warn = toastMock.warning.mock.calls.find((c) => String(c[0]).includes('kept because the old store has closed'))
    expect(warn?.[0]).toBe('2 undone, 1 kept because the old store has closed')
    const action = (warn![1] as { action: { label: string; onClick: () => void } }).action
    expect(action.label).toBe('Undo without a store')
    expect(undoWs).not.toHaveBeenCalled()

    action.onClick()
    await dialog()
    fireEvent.keyDown(await dialog(), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(undoWs).not.toHaveBeenCalled()

    action.onClick()
    const confirm = await dialogBtn('Undo without a store')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => expect(undoWs).toHaveBeenCalledTimes(1))
    expect(undoWs).toHaveBeenCalledWith('kept-tok')
    expect(undo).toHaveBeenCalledTimes(1)
  })
})
