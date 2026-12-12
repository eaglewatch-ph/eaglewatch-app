import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import type {
  InspectionAssignment, InspectionQuadrant, InspectionQuadrantPost, PoolPost,
} from '@/lib/post-inspections/types'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const mocks = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), del: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: mocks.breadcrumb }))
vi.mock('../../actions', () => ({
  createAssignment: mocks.create, updateAssignment: mocks.update, deleteAssignment: mocks.del,
}))

import AssignmentsEditor from '../AssignmentsEditor'

const post = (id: string, code: string): PoolPost => ({
  id, post_code: code, post_name: `Post ${code}`, shift_filter: 'BOTH', command_role: null,
  post_type: 'permanent', is_active: true, display_order: 1,
})
const POSTS = [post('sp1', 'SP1'), post('sp2', 'SP2'), post('p1', 'P1')]
const QUADRANTS: InspectionQuadrant[] = [
  { id: 'q1', detachment_id: 'det-1', name: 'Tower 1', sort_order: 10, updated_at: '2026-10-01T00:00:00Z' },
]
const QPOSTS: InspectionQuadrantPost[] = [{ quadrant_id: 'q1', post_id: 'p1' }]
const assignment = (id: string, spId: string, shift: 'DS' | 'NS'): InspectionAssignment => ({
  id, detachment_id: 'det-1', supervisory_post_id: spId, shift, covers_all: true,
  quadrant_ids: [], rounds_per_shift: 1, required_checks_per_shift: 1, is_active: true,
  updated_at: '2026-10-03T00:00:00Z',
})
// Two rows (one per shift section) so the delete must act on the clicked row.
const A1 = assignment('a1', 'sp1', 'DS')
const A2 = assignment('a2', 'sp2', 'NS')

const deleteBtns = () => screen.getAllByLabelText('Delete assignment')
const openDeleteFor = (idx: 0 | 1) => {
  render(<AssignmentsEditor detachmentId="det-1" assignments={[A1, A2]} quadrants={QUADRANTS}
    quadrantPosts={QPOSTS} posts={POSTS} canEdit />)
  fireEvent.click(deleteBtns()[idx])
}

beforeEach(() => {
  mocks.del.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('AssignmentsEditor delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openDeleteFor(1)
    expect(await dialog()).toHaveTextContent('Delete this assignment?')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(mocks.del).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.del).not.toHaveBeenCalled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('Escape closes the dialog and runs nothing', async () => {
    openDeleteFor(1)
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.del).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked row only (the second), once, then repaints', async () => {
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1))
    expect(mocks.del).toHaveBeenCalledWith('a2')
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call, closes when it settles', async () => {
    const slow = deferred<unknown>()
    mocks.del.mockReturnValue(slow.promise)
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(mocks.del).toHaveBeenCalledTimes(1)
    expect(await dialog()).toBeInTheDocument()
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned { error } toasts it, closes, does not repaint, and a retry works', async () => {
    mocks.del.mockResolvedValueOnce({ error: 'Assignment not found' })
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Assignment not found'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(() => deleteBtns()[1])
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call toasts the connection message, closes, repaints once, and a retry works', async () => {
    mocks.del.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Delete failed — check your connection and try again. The assignment may already be deleted.'))
    expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', 'post-inspections:assignment-delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(() => deleteBtns()[1])
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2))
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    mocks.del.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Delete failed — check your connection and try again. The assignment may already be deleted.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no breadcrumb, dialog closes', async () => {
    mocks.del.mockRejectedValueOnce(nextRedirect())
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(mocks.breadcrumb).not.toHaveBeenCalled()
  })
})
