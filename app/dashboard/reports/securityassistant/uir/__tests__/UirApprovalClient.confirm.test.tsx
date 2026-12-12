import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const softDeleteUirs = vi.fn()
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({
  softDeleteUirs: (...a: unknown[]) => softDeleteUirs(...a),
}))
const setUirStatusBulk = vi.fn()
vi.mock('../actions', () => ({
  approveUirAction: vi.fn(), reviseUirAction: vi.fn(), rejectUirAction: vi.fn(), returnToPendingUirAction: vi.fn(),
  setUirStatusBulk: (...a: unknown[]) => setUirStatusBulk(...a), getUirSectionIds: vi.fn(), reassignUirs: vi.fn(),
}))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh, replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('../UirViewSheet', () => ({ default: () => null }))
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))

import UirApprovalClient from '../UirApprovalClient'

const uir = (id: string, status: string) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  incident_type: 'theft', risk_category: 'blue', review_status: status, store_id: 's1', store_name: 'Store 1',
  detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Guard One',
  reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  approved_at: null, approved_by: null, approved_by_name: null,
  rejected_at: null, rejected_by: null, rejected_by_name: null, rejection_reason: null, revised_at: null,
})
const PENDING = [uir('p1', 'pending'), uir('p2', 'pending'), uir('p3', 'pending')]
const APPROVED = [uir('a1', 'approved'), uir('a2', 'approved')]

const renderIt = () => render(
  <UirApprovalClient
    pending={PENDING} forRevision={[]} rejected={[]} approved={APPROVED}
    counts={{ pending: 3, for_revision: 0, rejected: 0, approved: 2, total: 5 }}
    pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
    filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
    sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
    isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
    liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06"
  />,
)
// Each row renders a card and a table checkbox; either one drives the same selection.
// The open section's BulkBar: its "N selected" count and the actions beside it. Its Delete is
// queried inside it, not across the document — a whole-document getByRole recomputes visibility
// and the accessible name of every card and row button, and clickWhenEnabled re-runs it on every
// poll, which is what timed this file out on a loaded machine.
const bulkBar = () => screen.getByText(/^\d+ selected$/).parentElement as HTMLElement
const tick = (ref: string) => fireEvent.click(screen.getAllByLabelText(`Select UIR ${ref}`)[0])
const openBulk = (...refs: string[]) => {
  renderIt()
  refs.forEach(tick)
  // one BulkBar per section with a selection — click the Delete of the (only) open bar
  fireEvent.click(within(bulkBar()).getByRole('button', { name: 'Delete' }))
}

const deleteTrigger = () => within(bulkBar()).getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDeleteUirs.mockResolvedValue({ ok: true, count: 2 })
  window.confirm = vi.fn(() => true)
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('UirApprovalClient bulk delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openBulk('P1', 'P2')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete 2 UIRs?')
    expect(dlg).toHaveTextContent('They move to Trash — a super-admin can restore them.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDeleteUirs).not.toHaveBeenCalled()
  })

  it('uses the singular for one UIR', async () => {
    openBulk('P1')
    expect(await dialog()).toHaveTextContent('Delete 1 UIR?')
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulk('P1', 'P2')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDeleteUirs).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Confirm sends exactly the ids counted in the title, once, clears that selection and toasts with View Trash + View audit log', async () => {
    openBulk('P1', 'P2')
    expect(await dialog()).toHaveTextContent('Delete 2 UIRs?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteUirs).toHaveBeenCalledTimes(1)
    expect([...softDeleteUirs.mock.calls[0][0]].sort()).toEqual(['p1', 'p2'])
    const [msg, opts] = toast.success.mock.calls[0]
    expect(msg).toBe('2 moved to Trash.')
    expect(opts.action.label).toBe('View Trash')
    expect(opts.cancel.label).toBe('View audit log')
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/reports-trash?tab=uir')
    opts.cancel.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/audit-log?resource=guard_uir:')
    await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull())
    // The action revalidates on success (h21): the response already re-renders the route, so no second render.
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('clears only the section the Delete was clicked in', async () => {
    renderIt()
    tick('P1'); tick('A1')
    expect(screen.getAllByText('1 selected')).toHaveLength(2)
    const bars = screen.getAllByRole('button', { name: 'Delete' })
    expect(bars).toHaveLength(2)
    fireEvent.click(bars[1]) // the Approved section's bar
    expect(await dialog()).toHaveTextContent('Delete 1 UIR?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteUirs).toHaveBeenCalledWith(['a1'])
    await waitFor(() => expect(screen.getAllByText('1 selected')).toHaveLength(1))
    // The surviving selection is the Pending section's p1 (not the Approved one that was deleted).
    await clickWhenEnabled(deleteTrigger)
    expect(await dialog()).toHaveTextContent('Delete 1 UIR?')
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(softDeleteUirs).toHaveBeenCalledTimes(2))
    expect(softDeleteUirs).toHaveBeenLastCalledWith(['p1'])
  })

  it('stays pending on a slow server: buttons disabled, no second call, copy does not change', async () => {
    const slow = deferred<unknown>()
    softDeleteUirs.mockReturnValue(slow.promise)
    openBulk('P1', 'P2')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(await dialog()).toHaveTextContent('Delete 2 UIRs?')
    fireEvent.click(pending)
    expect(softDeleteUirs).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 2 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, keeps the selection, and a retry works', async () => {
    softDeleteUirs.mockResolvedValueOnce({ ok: false, error: 'Super-admin only' })
    openBulk('P1', 'P2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Super-admin only'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    expect(softDeleteUirs).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, keeps the selection, and a retry works', async () => {
    softDeleteUirs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('P1', 'P2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'uir:bulk-delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows, the fixed sentence and the selection stay', async () => {
    stubPing({ reachable: false })
    softDeleteUirs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('P1', 'P2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDeleteUirs.mockRejectedValueOnce('boom')
    openBulk('P1')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, selection kept', async () => {
    softDeleteUirs.mockRejectedValueOnce(nextRedirect())
    openBulk('P1', 'P2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDeleteUirs).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('the delete dialog has its own pending state: another action in flight does not make it open as "Deleting…"', async () => {
    const approve = deferred<unknown>()
    setUirStatusBulk.mockReturnValue(approve.promise)
    renderIt()
    tick('P1'); tick('A1')
    // Start a bulk Approve of the Pending selection and leave it hanging — the page-wide transition is now busy.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    // Open the delete dialog from the Approved section's bar while the approve is still in flight.
    const deletes = screen.getAllByRole('button', { name: 'Delete' })
    fireEvent.click(deletes[deletes.length - 1])
    const confirm = await dialogBtn('Delete')
    expect(confirm).toBeEnabled()
    expect(await dialogBtn('Cancel')).toBeEnabled()
    expect(within(await dialog()).queryByRole('button', { name: 'Deleting…' })).toBeNull()
    // Its own deferred delete still shows the pending label, disabled.
    const del = deferred<unknown>()
    softDeleteUirs.mockReturnValue(del.promise)
    fireEvent.click(confirm)
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    del.resolve({ ok: true, count: 1 })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    approve.resolve({ updated: 1, skipped: 0, updatedIds: ['p1'] })
  })

  it('Escape in the open dialog closes it without clearing the page selection', async () => {
    openBulk('P1', 'P2')
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(softDeleteUirs).not.toHaveBeenCalled()
  })

  it('an Escape a dialog already consumed (defaultPrevented, dialog gone from the DOM) leaves the selection alone', async () => {
    // Real Radix: a document CAPTURE listener closes the dialog + preventDefault()s, and React
    // flushes the unmount before the window bubble listener runs — so no dialog is queryable.
    renderIt()
    tick('P1'); tick('P2')
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(document.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull()
    const consume = (e: KeyboardEvent) => e.preventDefault()
    document.addEventListener('keydown', consume, true)
    let notPrevented = true
    try {
      await act(async () => {
        notPrevented = fireEvent.keyDown(document.body, { key: 'Escape' })
      })
    } finally {
      document.removeEventListener('keydown', consume, true)
    }
    expect(notPrevented).toBe(false) // the capture listener really did consume it
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })
})
