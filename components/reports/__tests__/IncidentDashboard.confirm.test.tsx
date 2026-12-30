import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const softDeleteIncidents = vi.fn()
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({
  softDeleteIncidents: (...a: unknown[]) => softDeleteIncidents(...a),
}))
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push, replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/critical-incident',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  bulkUpdateIncidentStatus: vi.fn(), bulkReopenIncidents: vi.fn(), bulkResendIncidentEmail: vi.fn(),
  reassignIncidents: vi.fn(), getBulkCiRecipientPreview: vi.fn().mockResolvedValue({ ok: false, error: 'no lookup in test' }),
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/assign-actions', () => ({
  assignIncident: vi.fn(), bulkAssignIncidents: vi.fn(),
}))
vi.mock('@/components/reports/IncidentViewSheet', () => ({ default: () => null }))
vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({ default: () => null }))
// Selection buttons stand in for the table's row checkboxes (the real hook + BulkBar run).
vi.mock('../IncidentTable', () => ({
  default: (p: { rows: { id: string }[]; onToggle?: (id: string) => void }) => (
    <div>{p.rows.map((r) => <button key={r.id} type="button" onClick={() => p.onToggle?.(r.id)}>{`select-${r.id}`}</button>)}</div>
  ),
}))

import IncidentDashboard from '../IncidentDashboard'
import { bulkResendIncidentEmail } from '@/app/dashboard/reports/securityassistant/critical-incident/actions'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const NOW = Date.parse('2026-09-10T00:00:00Z')
const row = (id: string, status: string) => ({
  id, incident_ref: id.toUpperCase(), risk_category: 'green', incident_type: null,
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', status,
  review_status: 'pending', is_resolved: false, resolved_at: null, sa_id: null, detachments: null,
  security_assistants: null, assigned_to: null, owner: null, submitted_by: 'u1',
})
const RECORDS = [row('i1', 'unresolved'), row('i2', 'unresolved'), row('r1', 'resolved'), row('s1', 'email_sent')]

function renderDashboard(isSuperAdmin = true) {
  const props = {
    allRecords: RECORDS, totalIncidentCount: RECORDS.length, isElevated: true, isAdmin: true, isSa: false, isSuperAdmin,
    currentSaId: null, currentSaName: null, userId: 'u1', notificationEmails: 'a@x.com',
    assignableUsers: [], today: '2026-09-10', nowMs: NOW,
  } as unknown as React.ComponentProps<typeof IncidentDashboard>
  return render(<IncidentDashboard {...props} />)
}
const select = (id: string) => fireEvent.click(screen.getByRole('button', { name: `select-${id}` }))
const openBulk = (...ids: string[]) => {
  renderDashboard()
  ids.forEach(select)
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
}

const deleteTrigger = () => screen.getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDeleteIncidents.mockResolvedValue({ ok: true, count: 2 })
  window.confirm = vi.fn(() => true)
  // jsdom has no matchMedia (useTableView reads it on mount).
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('IncidentDashboard bulk delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openBulk('i1', 'i2')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete 2 incidents?')
    expect(dlg).toHaveTextContent('They move to Trash — a super-admin can restore them.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDeleteIncidents).not.toHaveBeenCalled()
  })

  it('uses the singular for one incident', async () => {
    openBulk('i1')
    expect(await dialog()).toHaveTextContent('Delete 1 incident?')
  })

  it('has no Delete action for a non-super-admin', () => {
    renderDashboard(false)
    select('i1')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulk('i1', 'i2')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDeleteIncidents).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Confirm sends exactly the ids counted in the title, once, clears the selection and toasts with View Trash + View audit log', async () => {
    openBulk('i1', 'i2')
    expect(await dialog()).toHaveTextContent('Delete 2 incidents?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteIncidents).toHaveBeenCalledTimes(1)
    expect([...softDeleteIncidents.mock.calls[0][0]].sort()).toEqual(['i1', 'i2'])
    const [msg, opts] = toast.success.mock.calls[0]
    expect(msg).toBe('2 moved to Trash.')
    expect(opts.action.label).toBe('View Trash')
    expect(opts.cancel.label).toBe('View audit log')
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/reports-trash?tab=ci')
    opts.cancel.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/audit-log?resource=sa_critical_incident:')
    await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull())
    // The action revalidates on success (h21): the response already re-renders the route, so no second render.
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('clears only the queue section the Delete was clicked in (per-section clear callback)', async () => {
    renderDashboard()
    select('i1'); select('r1')
    expect(screen.getAllByText('1 selected')).toHaveLength(2)
    const deletes = screen.getAllByRole('button', { name: 'Delete' })
    expect(deletes).toHaveLength(2)
    fireEvent.click(deletes[1]) // the Resolved & Pending Review section's bar
    expect(await dialog()).toHaveTextContent('Delete 1 incident?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteIncidents).toHaveBeenCalledWith(['r1'])
    await waitFor(() => expect(screen.getAllByText('1 selected')).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Mark Resolved' })).toBeInTheDocument() // the active section's bar survives
  })

  it('stays pending on a slow server: buttons disabled, no second call, copy does not change', async () => {
    const slow = deferred<unknown>()
    softDeleteIncidents.mockReturnValue(slow.promise)
    openBulk('i1', 'i2')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(await dialog()).toHaveTextContent('Delete 2 incidents?')
    fireEvent.click(pending)
    expect(softDeleteIncidents).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 2 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, keeps the selection, and a retry works', async () => {
    softDeleteIncidents.mockResolvedValueOnce({ ok: false, error: 'Super-admin only' })
    openBulk('i1', 'i2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Super-admin only'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    expect(softDeleteIncidents).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, keeps the selection, and a retry works', async () => {
    softDeleteIncidents.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('i1', 'i2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'incident-dash:bulk-delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDeleteIncidents.mockRejectedValueOnce('boom')
    openBulk('i1')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, selection kept', async () => {
    softDeleteIncidents.mockRejectedValueOnce(nextRedirect())
    openBulk('i1', 'i2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDeleteIncidents).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })
})

// Failure caught: a bulk send that ran out of time unticks the incidents it never reached, so "send again" has nothing selected.
describe('IncidentDashboard bulk send that ran out of time', () => {
  it('keeps the incidents not started selected and says so', async () => {
    vi.mocked(bulkResendIncidentEmail).mockResolvedValue({ ok: true, processed: 0, skipped: 0, failed: 0, notStarted: ['s1'] })
    renderDashboard()
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Resend email' }))
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Resend 1 email' }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('1 not started, still selected: send again')))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })
})
