// h34 / #1913: the Employees list's bulk Undo no longer ignores its result. A returned failure toasts the server's fixed text; the
// RPC-failure text adds an `action.rejected` breadcrumb and ONE useSafeRefresh refresh (bare router.refresh x0); a rejection gets our own
// fixed text, the breadcrumb and the same single safe refresh. Success is one safe refresh too (the list's own useSafeRefresh; bare router.refresh x0). After any RETURNED result the
// h34 contract applies (lib/ui/safe-refresh.ts): noteServerReached() x1 (a successful retry clears the connection-lost toast), and a
// returned error that finds a recovery refresh owed runs it once.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'

const { refresh, safeRefresh, breadcrumb, toastMock, undo, undoWs, noteReached } = vi.hoisted(() => ({
  refresh: vi.fn(), safeRefresh: vi.fn(), breadcrumb: vi.fn(), undo: vi.fn(), undoWs: vi.fn(), noteReached: vi.fn(() => false),
  toastMock: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))
const captured: { config: QueuePageConfig<never> | null } = { config: null }

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/employees/list',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: noteReached }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '#' }) }))
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: QueuePageConfig<never> }) => { captured.config = p.config; return null },
}))
vi.mock('../EmployeeExpandedPanel', () => ({ default: () => null }))
vi.mock('../EmployeeSecondaryFilters', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('../../export-actions', () => ({ exportEmployeeRows: vi.fn() }))
vi.mock('../bulk-actions', () => ({
  bulkApplyEmployeeMovement: vi.fn(),
  bulkUndoEmployeeMovement: undo, bulkUndoEmployeeMovementWithoutStore: undoWs,
  recountEmployeeBulkFilter: vi.fn(async () => 2),
}))

import EmployeesListClient from '../EmployeesListClient'
import { BULK_UNDO_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const props = {
  sections: [], perPage: 25, grouped: false, canEdit: true, canFileMovement: true, filter: {}, activeFilters: [], sortRaw: null, cohort: 'guards',
  tierCounts: [], totalMatching: 2, grandTotal: 2, detachments: [], statuses: [], exportParams: {}, exportFilename: 'x',
  exportColumns: [], bulkEligibleMatching: 2,
}

function runUndo() {
  render(<EmployeesListClient {...(props as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
  const onUndo = captured.config?.bulkActions?.onUndo
  if (!onUndo) throw new Error('no onUndo')
  return onUndo({ token: 'tok', label: 'x' } as never)
}

beforeEach(() => { vi.clearAllMocks(); noteReached.mockReturnValue(false); captured.config = null })

describe('EmployeesListClient bulk undo', () => {
  it('success: ONE safe refresh, no toast, bare refresh x0', async () => {
    undo.mockResolvedValue({ ok: true })
    await runUndo()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(toastMock.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('fixed RPC-failure text: toasted as is, breadcrumb x1, ONE safe refresh, bare refresh x0', async () => {
    undo.mockResolvedValue({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    await runUndo()
    expect(toastMock.error).toHaveBeenCalledWith(BULK_UNDO_FAILED_MESSAGE)
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'employees-bulk:undo')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('another returned failure (gate / bad token): toasted, no refresh', async () => {
    undo.mockResolvedValue({ ok: false, error: 'Invalid undo token' })
    await runUndo()
    expect(toastMock.error).toHaveBeenCalledWith('Invalid undo token')
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejection: our own fixed text (no exception text), breadcrumb x1, ONE safe refresh, bare refresh x0, nothing thrown', async () => {
    undo.mockRejectedValue(new Error('socket hang up'))
    await expect(runUndo()).resolves.toBeUndefined()
    expect(JSON.stringify(toastMock.error.mock.calls)).not.toContain('socket hang up')
    expect(toastMock.error).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'employees-bulk:undo')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('success: noteServerReached x1 (clears a connection-lost toast from an earlier rejection); the success safe refresh is the repaint', async () => {
    undo.mockResolvedValue({ ok: true })
    await runUndo()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('returned error with a recovery refresh owed: ONE safe refresh, no breadcrumb, bare refresh x0', async () => {
    noteReached.mockReturnValue(true)
    undo.mockResolvedValue({ ok: false, error: 'Invalid undo token' })
    await runUndo()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(toastMock.error).toHaveBeenCalledWith('Invalid undo token')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error, nothing owed: noteServerReached x1, no refresh', async () => {
    undo.mockResolvedValue({ ok: false, error: 'Invalid undo token' })
    await runUndo()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('the fixed RPC-failure text while a refresh is also owed: still ONE safe refresh', async () => {
    noteReached.mockReturnValue(true)
    undo.mockResolvedValue({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    await runUndo()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledTimes(1)
  })

  it('a rejection is not an answer: noteServerReached x0', async () => {
    undo.mockRejectedValue(new Error('socket hang up'))
    await runUndo()
    expect(noteReached).not.toHaveBeenCalled()
  })
})

// 3b-1 B5: the result dialog's Undo through the rows API; a closed-store refusal offers "Undo without a store" (confirm-only unassign).
describe('EmployeesListClient bulk undo: Undo without a store', () => {
  it('toast "N undone, M kept"; the action opens the confirm; Escape sends nothing; confirm sends ONLY the refused token, once', async () => {
    undo.mockResolvedValue({ ok: true, undone: 3, keptClosed: { token: 'kept-tok', count: 2 } })
    undoWs.mockResolvedValue({ ok: true, unassigned: 2 })
    await runUndo()
    expect(toastMock.warning.mock.calls[0][0]).toBe('3 undone, 2 kept because the old store has closed')
    const action = (toastMock.warning.mock.calls[0][1] as { action: { label: string; onClick: () => void } }).action
    expect(action.label).toBe('Undo without a store')
    expect(undoWs).not.toHaveBeenCalled()

    action.onClick()
    fireEvent.keyDown(await dialog(), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(undoWs).not.toHaveBeenCalled()

    action.onClick()
    const confirm = await dialogBtn('Undo without a store')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await waitFor(() => expect(undoWs).toHaveBeenCalledTimes(1))
    expect(undoWs).toHaveBeenCalledWith('kept-tok')
  })
})
