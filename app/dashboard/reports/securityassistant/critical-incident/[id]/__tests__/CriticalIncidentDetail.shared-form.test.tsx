import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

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

// Task 10a regression: the shared narrative form's behaviour on THIS consumer, in edit mode. No ReportTextProvider here, so the
// form follows the `incident` prop (rev + text).
const incident = {
  id: 'inc-1', incident_ref: 'CI-1', status: 'pending', risk_category: 'red', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', last_emailed_at: null,
  last_email_recipients: null, narrative_rev: 1, cctv_requested: false, cctv_given_to_police: false,
  assigned_to: null, owner: null, reviewer_notes: null, detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
  shared_audience: null, who_text: 'A who', what_text: 'A what', why_text: 'B why',
}
type Incident = typeof incident
function view(inc: Incident) {
  const props = {
    incident: inc, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: true, initialEditing: true, canResolve: true,
    isAdmin: true, isSa: false, isSuperAdmin: false,
    notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [],
    lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true },
    nowMs: Date.parse('2026-09-10T00:00:00Z'), aiReviewHint: false,
  } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>
  return <CriticalIncidentDetail {...props} />
}
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!
const type = (n: string, value: string) => fireEvent.input(el(n), { target: { value } })
const draftKeys = () => Object.keys(localStorage).filter((k) => k.startsWith('ew:draft:'))

beforeEach(() => { localStorage.clear(); updateSACriticalIncident.mockReset() })
afterEach(() => cleanup())

describe('CriticalIncidentDetail on the shared narrative form (10a)', () => {
  // MUTATION: make adopt() refuse a clean advance (drop `setSnapshot(next)` in narrative-form.tsx) -> red
  it('(i) clean adopt: a newer rev with no typing lands in the field and the bases', () => {
    const { rerender } = render(view(incident))
    rerender(view({ ...incident, narrative_rev: 2, what_text: 'AI what' }))
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__base_what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: adopt clean fields (WHY) while a conflict holds the update -> red
  it('(ii) a dirty changed field holds the WHOLE update: the other changed field and the rev stay put, notice shown', () => {
    const { rerender } = render(view(incident))
    type('what_text', 'my edit')
    rerender(view({ ...incident, narrative_rev: 2, what_text: 'AI what', why_text: 'AI why' }))
    expect(el('what_text').value).toBe('my edit')
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(hidden('__base_why_text').value).toBe('B why')
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
  })
  // MUTATION: make reloadConflicts skip adopt(next) -> red
  it('(iii) Reload advances every field and the rev together', () => {
    const { rerender } = render(view(incident))
    type('what_text', 'my edit')
    rerender(view({ ...incident, narrative_rev: 2, what_text: 'AI what', why_text: 'AI why' }))
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    expect(el('what_text').value).toBe('AI what')
    expect(el('why_text').value).toBe('AI why')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: make field().onInput add to dirty unconditionally -> red
  it('(iv) newline-equivalent input (server CRLF, textarea LF) raises no conflict', () => {
    const crlf = { ...incident, what_text: 'a\r\nb' }
    const { rerender } = render(view(crlf))
    type('what_text', 'a\nb')
    rerender(view({ ...crlf, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: drop the dirty.delete on the clean branch of onInput -> red
  it('(v) typing back to the original makes the field clean (this form keeps no stored draft)', () => {
    const { rerender } = render(view(incident))
    type('what_text', 'my edit')
    type('what_text', 'A what')
    expect(draftKeys()).toEqual([])
    rerender(view({ ...incident, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(el('what_text').value).toBe('AI what')
  })
  // MUTATION: drop the auto-adopt after a revert (adoptHeld call in narrative-form onInput) -> red
  it('(vi) conflict then revert: the held update is adopted, the notice is gone, Save posts the NEW rev', async () => {
    updateSACriticalIncident.mockResolvedValue({ success: true, narrativeRev: 3, narrative: { what_text: 'AI what' } })
    const { rerender } = render(view(incident))
    type('what_text', 'my edit')
    rerender(view({ ...incident, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
    type('what_text', 'A what')
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(screen.getByText('Updated to the latest version.')).toBeTruthy()
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
    fireEvent.submit(el('what_text').form!)
    await waitFor(() => expect(updateSACriticalIncident).toHaveBeenCalled())
    const fd = updateSACriticalIncident.mock.calls[0][2] as FormData
    expect(fd.get('__narrative_rev')).toBe('2')
    expect(fd.get('what_text')).toBe('AI what')
  })
})
