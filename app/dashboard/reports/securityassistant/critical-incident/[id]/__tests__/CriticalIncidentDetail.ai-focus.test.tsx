import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({
  updateSACriticalIncident: vi.fn(), updateIncidentStatus: vi.fn(), resendIncidentEmail: vi.fn(),
  resendIncidentEmailToLastRecipients: vi.fn(), reassignIncidents: vi.fn(), getIncidentDeliveryStatus: vi.fn().mockResolvedValue({}),
}))
vi.mock('../../assign-actions', () => ({ assignIncident: vi.fn(), setIncidentSharedAudience: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
// The real "Review suggestions" control lives in StatusActions (covered by StatusActions.ai-nudge.test); here it is a stand-in
// button wired to the SAME onReviewAi prop the detail page passes, so the page's handler is what runs.
vi.mock('@/components/reports/StatusActions', () => ({
  default: ({ onReviewAi }: { onReviewAi?: () => void }) => <button type="button" onClick={() => onReviewAi?.()}>Review suggestions</button>,
}))
vi.mock('@/components/reports/ai-grammar/AiGrammarPanel', () => ({ default: () => <p>panel body</p> }))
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

const incident = {
  id: 'inc-1', incident_ref: 'CI-1', status: 'pending', risk_category: 'red', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', last_emailed_at: null,
  last_email_recipients: null, narrative_rev: 0, cctv_requested: false, cctv_given_to_police: false,
  assigned_to: null, owner: null, reviewer_notes: null, detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
  shared_audience: null,
}
function renderDetail(aiReviewHint: boolean) {
  const props = {
    incident, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: false, canResolve: true,
    isAdmin: true, isSa: false, isSuperAdmin: true,
    notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [],
    lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true },
    nowMs: Date.parse('2026-09-10T00:00:00Z'), aiReviewHint,
  } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>
  return render(<CriticalIncidentDetail {...props} />)
}
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('CriticalIncidentDetail — "Review suggestions" lands in the AI panel', () => {
  // MUTATION: remove `.focus` from focusAiPanel (components/reports/ai-grammar/focus-ai-panel.ts) -> activeElement stays on the button -> red
  // MUTATION: drop tabIndex={-1} from the CI wrapper in CriticalIncidentDetail.tsx -> red
  it('scrolls to the #ai-grammar-panel wrapper and moves FOCUS into it in the next frame (it is focusable: tabIndex -1)', async () => {
    const view = renderDetail(true)
    const panel = view.container.querySelector('#ai-grammar-panel') as HTMLElement
    expect(panel.getAttribute('tabindex')).toBe('-1')
    expect(panel.className).toContain('focus:outline-none')
    const scroll = vi.fn()
    panel.scrollIntoView = scroll
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frames.push(cb); return frames.length })
    const focus = vi.spyOn(panel, 'focus')
    fireEvent.click(screen.getByRole('button', { name: 'Review suggestions' }))
    expect(document.activeElement?.id).not.toBe('ai-grammar-panel')   // nothing happens before the frame
    expect(scroll).not.toHaveBeenCalled()
    await act(async () => { frames.splice(0).forEach((cb) => cb(0)) })
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement?.id).toBe('ai-grammar-panel')
  })
  // MUTATION: drop role="region" / aria-label from the CI wrapper in CriticalIncidentDetail.tsx -> red
  it('the focused wrapper has an accessible name (a labelled region)', () => {
    const view = renderDetail(true)
    const region = within(view.container).getByRole('region', { name: 'AI grammar review' })
    expect(region.id).toBe('ai-grammar-panel')
  })
  it('hint off ⇒ no panel wrapper, so nothing to focus', () => {
    const view = renderDetail(false)
    expect(view.container.querySelector('#ai-grammar-panel')).toBeNull()
  })
})
