import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const updateSACriticalIncident = vi.hoisted(() => vi.fn())
vi.mock('../../actions', () => ({
  updateSACriticalIncident, updateIncidentStatus: vi.fn(), resendIncidentEmail: vi.fn(),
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
import { ReportTextProvider, useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'


// Final-wave sibling check of UirReviewForm F1 (R13): CriticalIncidentDetail has the same delayed-save gap. A save reply that lands AFTER Keep mine
// (the provider already at a newer rev) used to leave its narrative form on the OLD reply's text and bases: the provider ignores the older reply,
// so nothing moved the form again, and re-entering Edit showed stale text under a stale base rev. useNarrativeBridge now reconciles it here too.
const incident = {
  id: 'inc-1', incident_ref: 'CI-1', status: 'pending', risk_category: 'red', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', last_emailed_at: null,
  last_email_recipients: null, narrative_rev: 1, cctv_requested: false, cctv_given_to_police: false,
  assigned_to: null, owner: null, reviewer_notes: null, detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
  shared_audience: null, who_text: 'A who', what_text: 'A what', why_text: 'B why',
}
function Probe() {
  const t = useReportText()
  return (
    <>
      <span data-testid="ctx-rev">{t?.rev}</span>
      <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'AI what' }, 3)}>ai apply rev 3</button>
    </>
  )
}
function view() {
  const props = {
    incident, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: true, initialEditing: true, canResolve: true,
    isAdmin: true, isSa: false, isSuperAdmin: false,
    notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [],
    lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true },
    nowMs: Date.parse('2026-09-10T00:00:00Z'), aiReviewHint: false,
  } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>
  return (
    <ReportTextProvider initialRev={1} initialValues={{ who_text: 'A who', what_text: 'A what', why_text: 'B why' }}>
      <CriticalIncidentDetail {...props} />
      <Probe />
    </ReportTextProvider>
  )
}
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!

beforeEach(() => { localStorage.clear(); updateSACriticalIncident.mockReset() })
afterEach(() => cleanup())

describe('CriticalIncidentDetail: Keep mine, THEN an older save reply (R13)', () => {
  // MUTATION: replace the useNarrativeBridge call in CriticalIncidentDetail with the bare push effect (no reconcile) -> red
  it('the form ends on the provider rev 3 text and bases when Edit is opened again', async () => {
    let release!: (v: unknown) => void
    updateSACriticalIncident.mockImplementation(() => new Promise((r) => { release = r }))
    render(view())
    fireEvent.input(el('what_text'), { target: { value: 'my edit' } })
    fireEvent.submit(el('what_text').form!)
    fireEvent.click(screen.getByText('ai apply rev 3'))
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Keep mine/ }))
    await act(async () => { release({ success: true, narrativeRev: 2, narrative: { what_text: 'my edit' } }) })
    expect(screen.getByTestId('ctx-rev').textContent).toBe('3')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('3')
    expect(hidden('__base_what_text').value).toBe('AI what')
  })
})
