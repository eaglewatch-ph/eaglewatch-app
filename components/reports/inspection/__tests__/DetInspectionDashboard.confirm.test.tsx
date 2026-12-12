import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const push = vi.fn()
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const MAYBE = 'Delete failed — check your connection and try again. It may already be in Trash.'
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push, replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/inspection/det',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))

import DetInspectionDashboard, { type DetRow } from '../DetInspectionDashboard'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'

const softDelete = vi.fn()
const det = (id: string, by = 'u1'): DetRow => ({
  id, submitted_at: '2026-10-05T02:00:00Z', submitted_by: by, total_violations: 1, review_status: 'pending',
  reviewer_notes: null, detachment_id: 'd1', sa_id: 'sa1', detachments: { name: 'Det 1' }, security_assistants: { full_name: 'SA One' },
})
const RECORDS = [det('n1'), det('n2'), det('n3')]

const renderIt = (records: DetRow[] = RECORDS, extra: Record<string, unknown> = {}) => render(
  <RefreshGate><DetInspectionDashboard
    records={records} isElevated detachmentOptions={[{ id: 'd1', name: 'Det 1' }]} isAdmin currentUserId="u1"
    softDelete={softDelete} trashTab="inspection_ps_det" auditResource="sa_inspection_ps_det"
    viewHrefBase="/dashboard/reports/securityassistant/inspection/det" nowMs={Date.parse('2026-10-06T04:00:00Z')}
    {...(extra as object)}
  /></RefreshGate>,
)
// The per-row checkboxes share one label; they render in record order (the header one is "Select all").
const tickRow = (i: number) => fireEvent.click(screen.getAllByLabelText('Select inspection')[i])
const openBulk = (...rows: number[]) => {
  renderIt()
  rows.forEach(tickRow)
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
}

const deleteTrigger = () => screen.getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDelete.mockResolvedValue({ ok: true, count: 2, skipped: 0 })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('DetInspectionDashboard bulk delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openBulk(0, 1)
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete 2 inspections?')
    expect(dlg).toHaveTextContent('They move to Trash — a super-admin can restore them.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
  })

  it('uses the singular for one inspection', async () => {
    openBulk(0)
    expect(await dialog()).toHaveTextContent('Delete 1 inspection?')
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDelete).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Confirm calls the injected softDelete with exactly the ids counted in the title, once, and toasts with the injected tab + audit resource', async () => {
    openBulk(0, 2)
    expect(await dialog()).toHaveTextContent('Delete 2 inspections?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDelete).toHaveBeenCalledTimes(1)
    expect([...softDelete.mock.calls[0][0]].sort()).toEqual(['n1', 'n3'])
    const [msg, opts] = toast.success.mock.calls[0]
    expect(msg).toBe('2 moved to Trash.')
    expect(opts.action.label).toBe('View Trash')
    expect(opts.cancel.label).toBe('View audit log')
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/reports-trash?tab=inspection_ps_det')
    opts.cancel.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/audit-log?resource=sa_inspection_ps_det:')
    await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull())
    // Today's behaviour kept: a repaint after a successful delete.
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('keeps the "(N skipped — not yours)" text on a partial result', async () => {
    softDelete.mockResolvedValueOnce({ ok: true, count: 2, skipped: 1 })
    openBulk(0, 1, 2)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.success.mock.calls[0][0]).toBe('2 moved to Trash (1 skipped — not yours).')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a no-op (count 0) says nothing moved, with no success toast and no View Trash action, and still repaints', async () => {
    softDelete.mockResolvedValueOnce({ ok: true, count: 0, skipped: 2 })
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(toast.info.mock.calls[0][0]).toBe('Nothing moved to Trash (2 skipped — not yours)')
    expect(toast.info.mock.calls[0][1]).toBeUndefined()
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a no-op with nothing skipped says exactly "Nothing moved to Trash"', async () => {
    softDelete.mockResolvedValueOnce({ ok: true, count: 0 })
    openBulk(0)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Nothing moved to Trash'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call, copy does not change', async () => {
    const slow = deferred<unknown>()
    softDelete.mockReturnValue(slow.promise)
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(await dialog()).toHaveTextContent('Delete 2 inspections?')
    fireEvent.click(pending)
    expect(softDelete).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 2, skipped: 0 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error (or a default), closes, keeps the selection, and a retry works', async () => {
    softDelete.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    softDelete.mockResolvedValueOnce({ ok: false })
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    expect(softDelete).toHaveBeenCalledTimes(3)
  })

  it('a rejected call shows the fixed sentence, records the breadcrumb, refreshes once, closes, keeps the selection, and a retry works', async () => {
    softDelete.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'inspection-det-dashboard:bulk-delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
  })

  it('a rejected call with the server unreachable (h34): fixed sentence stays, no router.refresh, the connection toast shows, selection kept', async () => {
    stubPing({ reachable: false })
    softDelete.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    softDelete.mockRejectedValueOnce('boom')
    openBulk(0)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, selection kept', async () => {
    softDelete.mockRejectedValueOnce(nextRedirect())
    openBulk(0, 1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDelete).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })
})

// The deleted rows stay listed until the refreshed rows land, so a re-selected row + a second bulk Delete would act on stale data: the bulk lock
// (isBulk) must hold until they land, on the success path and on the recovery refresh after a rejection (the delete may have landed). A refresh
// run outside startBulk releases it as soon as the probe returns.
describe('DetInspectionDashboard bulk delete — the bulk lock outlives the action until the refreshed rows land', () => {
  it.each([
    ['a successful delete', () => softDelete.mockResolvedValueOnce({ ok: true, count: 2, skipped: 0 }), true],
    ['a rejected delete', () => softDelete.mockRejectedValueOnce(new TypeError('Failed to fetch')), false],
  ])('%s keeps the bulk Delete disabled until the rows land', async (label, arm, selectionCleared) => {
    arm()
    openBulk(0, 1)
    const gate = holdNextRefresh(refresh)
    fireEvent.click(await dialogBtn('Delete'))
    await gate.started()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    if (selectionCleared) tickRow(0) // the old rows are still listed: select one again
    expect(deleteTrigger()).toBeDisabled()
    await gate.release()
    // A selection made while the transition was held only settles with the next interaction (a second tick), so tick again before asserting the unlock.
    if (selectionCleared) tickRow(1)
    await waitFor(() => expect(deleteTrigger()).toBeEnabled())
  })
})
