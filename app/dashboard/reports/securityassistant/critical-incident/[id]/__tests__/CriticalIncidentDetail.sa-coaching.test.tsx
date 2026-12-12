import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({
  updateSACriticalIncident: vi.fn(), updateIncidentStatus: vi.fn(), resendIncidentEmail: vi.fn(),
  resendIncidentEmailToLastRecipients: vi.fn(), reassignIncidents: vi.fn(), getIncidentDeliveryStatus: vi.fn().mockResolvedValue({}),
}))
vi.mock('../../assign-actions', () => ({ assignIncident: vi.fn(), setIncidentSharedAudience: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
vi.mock('@/components/reports/StatusActions', () => ({ default: () => null }))
vi.mock('@/components/reports/ai-grammar/AiGrammarPanel', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/ResendEmailForm', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/UirsBeforeCard', () => ({ default: () => null }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => null }))
vi.mock('@/components/reports/RatingSelector', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('../../CiShareLinkDialog', () => ({ CiShareLinkDialog: () => null }))
vi.mock('../../CiLiveLinkChip', () => ({ CiLiveLinkChip: () => null }))
vi.mock('next/image', () => ({ default: () => null }))

import CriticalIncidentDetail from '../CriticalIncidentDetail'

const SA_ID = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
const incident = {
  id: 'inc-1', incident_ref: 'CI-1', status: 'pending', risk_category: 'red', incident_type: 'theft', sa_id: SA_ID,
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', last_emailed_at: null,
  last_email_recipients: null, narrative_rev: 0, cctv_requested: false, cctv_given_to_police: false,
  assigned_to: null, owner: null, reviewer_notes: null, detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
  shared_audience: null,
}
function renderDetail(extra: Record<string, unknown>, inc: object = incident) {
  const props = {
    incident: inc, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: false, canResolve: true,
    isAdmin: true, isSa: false, isSuperAdmin: true,
    notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [],
    lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true },
    nowMs: Date.parse('2026-09-10T00:00:00Z'), ...extra,
  } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>
  return render(<CriticalIncidentDetail {...props} />)
}
afterEach(cleanup)

// MUTATIONS (each performed once, then reverted): drop the `showSaCoaching &&` test -> the false / omitted cases red;
// link to `incident.id` instead of `sa_id` -> the href case red; drop the sr-only subject -> the accessible-name case red.
describe('CriticalIncidentDetail header: SA coaching link', () => {
  it('shown when the server says so: href to the CI\'s SA, accessible name "Coaching → for <SA>"', () => {
    renderDetail({ showSaCoaching: true })
    const link = screen.getByRole('link', { name: /Coaching →\s*for SA One/ })
    expect(link).toHaveAttribute('href', `/dashboard/reports/securityassistant/critical-incident/stats/sa/${SA_ID}/coaching`)
    expect(link).toHaveTextContent('Coaching →')
  })
  it('absent when the server says false, and when the prop is omitted', () => {
    renderDetail({ showSaCoaching: false })
    expect(screen.queryByText(/Coaching →/)).toBeNull()
    cleanup()
    renderDetail({})
    expect(screen.queryByText(/Coaching →/)).toBeNull()
  })
  it('absent when the case has no sa_id, even with the audience true', () => {
    renderDetail({ showSaCoaching: true }, { ...incident, sa_id: null })
    expect(screen.queryByText(/Coaching →/)).toBeNull()
  })
})
