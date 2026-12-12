import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import type { InspectionQuadrant, InspectionQuadrantPost, PoolPost } from '@/lib/post-inspections/types'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const mocks = vi.hoisted(() => ({
  create: vi.fn(), rename: vi.fn(), move: vi.fn(), del: vi.fn(), addPost: vi.fn(), removePost: vi.fn(),
  refresh: vi.fn(), breadcrumb: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: mocks.breadcrumb }))
vi.mock('../../actions', () => ({
  createQuadrant: mocks.create, renameQuadrant: mocks.rename, moveQuadrant: mocks.move,
  deleteQuadrant: mocks.del, addPostToQuadrant: mocks.addPost, removePostFromQuadrant: mocks.removePost,
}))

import QuadrantBoard from '../QuadrantBoard'

const Q1: InspectionQuadrant = { id: 'q1', detachment_id: 'det-1', name: 'Tower 1', sort_order: 10, updated_at: '2026-10-01T00:00:00Z' }
const Q2: InspectionQuadrant = { id: 'q2', detachment_id: 'det-1', name: 'Tower 2', sort_order: 20, updated_at: '2026-10-02T00:00:00Z' }
const post = (id: string, code: string): PoolPost => ({
  id, post_code: code, post_name: `Post ${code}`, shift_filter: 'BOTH', command_role: null,
  post_type: 'permanent', is_active: true, display_order: 1,
})
const QPOSTS: InspectionQuadrantPost[] = [{ quadrant_id: 'q1', post_id: 'p1' }]

const deleteBtns = () => screen.getAllByLabelText('Delete quadrant')
const openDeleteFor = (idx: 0 | 1) => {
  render(<QuadrantBoard detachmentId="det-1" quadrants={[Q1, Q2]} quadrantPosts={QPOSTS}
    posts={[post('p1', 'P1'), post('p2', 'P2')]} canEdit />)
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

describe('QuadrantBoard delete confirmation', () => {
  it('opens an in-app alertdialog naming the quadrant, never window.confirm, and does nothing yet', async () => {
    openDeleteFor(1)
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete quadrant "Tower 2"?')
    expect(dlg).toHaveTextContent('Its posts become unassigned.')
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

  it('Confirm deletes the clicked quadrant only (the second), once, then repaints', async () => {
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1))
    expect(mocks.del).toHaveBeenCalledWith('q2')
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
    // The title still names the quadrant while pending.
    expect(await dialog()).toHaveTextContent('Delete quadrant "Tower 2"?')
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned { error } toasts it, closes, repaints once (the delete may have committed), and a retry works', async () => {
    mocks.del.mockResolvedValueOnce({ error: 'Failed to delete quadrant' })
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to delete quadrant'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(() => deleteBtns()[1])
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2))
  })

  it('a rejected call toasts the connection message, closes, and a retry works', async () => {
    mocks.del.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Delete failed — check your connection and try again. The quadrant may already be deleted.'))
    expect(mocks.breadcrumb).toHaveBeenCalledWith('action.rejected', 'post-inspections:quadrant-delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => deleteBtns()[1])
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(2))
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    mocks.del.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Delete failed — check your connection and try again. The quadrant may already be deleted.'))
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
