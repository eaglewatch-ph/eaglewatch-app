// #2270 batch f: the last raw error-text sites show a FIXED sentence (or the signed-out note), never the caught text.
// Guard-facing sites carry no "reload" wording. (The two lib/storage sites have their own *.failure-text.test files.)
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const RAW = 'Failed to find Server Action "40abc"'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/critical-incident',
  useSearchParams: () => new URLSearchParams(),
}))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const fetchCrossDetachmentAllowance = vi.fn()
vi.mock('@/lib/allowance/cross-detachment-actions', () => ({ fetchCrossDetachmentAllowance: (...a: unknown[]) => fetchCrossDetachmentAllowance(...a) }))
const fetchDetachmentSnapshot = vi.fn()
const fetchCoincidingRequests = vi.fn()
vi.mock('@/lib/guard-requests/decision-support-actions', () => ({
  fetchDetachmentSnapshot: (...a: unknown[]) => fetchDetachmentSnapshot(...a),
  fetchCoincidingRequests: (...a: unknown[]) => fetchCoincidingRequests(...a),
}))
const getBulkCiRecipientPreview = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  bulkUpdateIncidentStatus: vi.fn(), bulkReopenIncidents: vi.fn(), bulkResendIncidentEmail: vi.fn(),
  reassignIncidents: vi.fn(), getBulkCiRecipientPreview: (...a: unknown[]) => getBulkCiRecipientPreview(...a),
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/assign-actions', () => ({
  assignIncident: vi.fn(), bulkAssignIncidents: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
vi.mock('@/components/reports/IncidentViewSheet', () => ({ default: () => null }))
vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({ default: () => null }))
// Selection buttons stand in for the table's row checkboxes (the real hook + BulkBar run).
vi.mock('@/components/reports/IncidentTable', () => ({
  default: (p: { rows: { id: string }[]; onToggle?: (id: string) => void }) => (
    <div>{p.rows.map((r) => <button key={r.id} type="button" onClick={() => p.onToggle?.(r.id)}>{`select-${r.id}`}</button>)}</div>
  ),
}))
const deleteDtrEntry = vi.fn()
vi.mock('@/lib/dtr-actions', () => ({
  confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(),
  deleteDtrEntry: (...a: unknown[]) => deleteDtrEntry(...a),
}))
const deleteGuardSoundoffSilent = vi.fn()
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(),
  deleteGuardSoundoffSilent: (...a: unknown[]) => deleteGuardSoundoffSilent(...a),
}))

import AllowanceAcrossDetachmentsClient from '@/app/dashboard/admin/human-resources/employees/[id]/AllowanceAcrossDetachmentsClient'
import DetachmentDetailsPanel from '@/components/guard-requests/forms/shared/DetachmentDetailsPanel'
import IncidentDashboard from '@/components/reports/IncidentDashboard'
import SoundoffCellCard, { type SoundoffSummary } from '@/components/reports/dmc/SoundoffCellCard'

beforeEach(() => {
  stubPing()
  window.confirm = vi.fn(() => true)
  // jsdom has no matchMedia (useTableView reads it on mount).
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('AllowanceAcrossDetachmentsClient load failure', () => {
  it('shows the fixed load sentence, never the caught text, and records load.failed', async () => {
    fetchCrossDetachmentAllowance.mockRejectedValueOnce(new Error(RAW))
    render(<AllowanceAcrossDetachmentsClient employeeId="e1" />)
    expect(await screen.findByText("Couldn't load the allowance across detachments — reload and try again.")).toBeInTheDocument()
    expect(screen.queryByText(new RegExp(RAW))).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'allowance-across-detachments:load')
  })

  it('a signed-out rejection shows the signed-out note', async () => {
    fetchCrossDetachmentAllowance.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<AllowanceAcrossDetachmentsClient employeeId="e1" />)
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
  })
})

describe('DetachmentDetailsPanel load failure (guard-facing: no "reload")', () => {
  const panel = () => render(<DetachmentDetailsPanel detachmentId="d1" startDate="2026-10-01" endDate="2026-10-02" subjectGuardId="g1" />)

  it('shows the fixed sentence without the word reload, never the caught text', async () => {
    fetchDetachmentSnapshot.mockRejectedValueOnce(new Error(RAW))
    fetchCoincidingRequests.mockResolvedValue([])
    panel()
    const text = 'Loading the detachment context failed — check your connection and try again.'
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(text).not.toMatch(/reload/i)
    expect(screen.queryByText(new RegExp(RAW))).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'detachment-details-panel:load')
  })

  it('a signed-out rejection shows the signed-out note', async () => {
    fetchDetachmentSnapshot.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    fetchCoincidingRequests.mockResolvedValue([])
    panel()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
  })
})

describe('IncidentDashboard recipient lookup rejection', () => {
  const row = (id: string, status: string) => ({
    id, incident_ref: id.toUpperCase(), risk_category: 'green', incident_type: null,
    incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', status,
    review_status: 'pending', is_resolved: false, resolved_at: null, sa_id: null, detachments: null,
    security_assistants: null, assigned_to: null, owner: null, submitted_by: 'u1',
  })
  const RECORDS = [row('i1', 'unresolved'), row('r1', 'resolved')]
  function open() {
    const props = {
      allRecords: RECORDS, totalIncidentCount: RECORDS.length, isElevated: true, isAdmin: true, isSa: false, isSuperAdmin: true,
      currentSaId: null, currentSaName: null, userId: 'u1', notificationEmails: 'a@x.com',
      assignableUsers: [], today: '2026-09-10', nowMs: Date.parse('2026-09-10T00:00:00Z'),
    } as unknown as React.ComponentProps<typeof IncidentDashboard>
    render(<IncidentDashboard {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'select-r1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
  }

  it('shows a fixed sentence in the recipients note, never the caught text', async () => {
    getBulkCiRecipientPreview.mockRejectedValueOnce(new Error(RAW))
    open()
    expect(await screen.findByText(/Couldn't resolve the recipients for this selection/)).toHaveTextContent(
      'The recipient lookup failed — check your connection and try again.',
    )
    expect(screen.queryByText(new RegExp(RAW))).toBeNull()
  })

  it('a signed-out rejection shows the signed-out note there', async () => {
    getBulkCiRecipientPreview.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    open()
    expect(await screen.findByText(/Couldn't resolve the recipients for this selection/)).toHaveTextContent(SIGNED_OUT_NOTE)
  })
})

describe('SoundoffCellCard delete rejection (guard-facing: no "reload")', () => {
  const so = (id: string, type: 'start' | 'end'): SoundoffSummary => ({
    id, type, shift: 'DS', hoursRendered: type === 'end' ? 12 : null, photoUrl: null, photoSource: null,
    latitude: null, longitude: null, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
    submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
    editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
  })
  const TARGET = {
    guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: null,
    startSoundoff: so('s-start', 'start'), endSoundoff: so('s-end', 'end'), dayOffSoundoff: null,
    guardId: 'g1', detachmentId: 'd1', entryId: 'e1', confirmed: false, manuallyEdited: true, dtrStatus: 'present',
  }
  const renderIt = () => render(<SoundoffCellCard target={TARGET} revalidatePath="/dashboard/reports/dmc" onClose={vi.fn()} />)
  const SOUNDOFF = 'Delete failed — check your connection and try again. It may already be in Trash.'
  const DTR = 'Delete failed — check your connection and try again. It may already be deleted.'

  it('sound-off delete: fixed sentence, never the caught text', async () => {
    deleteGuardSoundoffSilent.mockRejectedValueOnce(new Error(RAW))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SOUNDOFF))
    expect(toast.error).not.toHaveBeenCalledWith(RAW)
    expect(SOUNDOFF).not.toMatch(/reload/i)
  })

  it('DTR entry delete: fixed sentence, never the caught text', async () => {
    deleteDtrEntry.mockRejectedValueOnce(new Error(RAW))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Delete entry' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DTR))
    expect(toast.error).not.toHaveBeenCalledWith(RAW)
    expect(DTR).not.toMatch(/reload/i)
  })

  it('a signed-out rejection toasts the signed-out note', async () => {
    deleteGuardSoundoffSilent.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
  })
})
