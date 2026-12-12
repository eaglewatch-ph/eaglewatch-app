import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, act, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// After a send that may have written, the sheet re-reads its client-fetched data (#1271).
// The bounce warnings / auto groups shown in the forms come from getIncidentAutoRecipients,
// a separate effect — it must re-read too, without blanking the form while it does.
const { resend, auto, refresh, push, toast } = vi.hoisted(() => ({
  resend: vi.fn(), auto: vi.fn(), refresh: vi.fn(), push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useShortcutSection: () => {} }))
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))
// Renders the warnings it was handed, so the assertion is on what reached the form.
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles', () => ({
  default: ({ data }: { data: { bounced: { email: string }[]; bounceCheckFailed?: boolean } }) => (
    <>
      <p data-testid="bounced">{data.bounced.map((b) => b.email).join('|')}</p>
      <p data-testid="check-failed">{String(!!data.bounceCheckFailed)}</p>
    </>
  ),
}))
vi.mock('@/components/reports/StatusActions', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/CiShareLinkDialog', () => ({ CiShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/CiLiveLinkChip', () => ({ CiLiveLinkChip: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/DeliveryBadge', () => ({ DeliveryBadge: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  updateIncidentStatus: vi.fn(),
  resendIncidentEmail: resend,
  getIncidentAutoRecipients: auto,
  getIncidentDeliveryStatus: vi.fn().mockResolvedValue({}),
}))
vi.mock('@/lib/supabase/client', () => {
  const full = {
    id: 'i1', who_text: null, what_text: null, when_text: null, where_text: null, why_text: null, how_text: null,
    investigation_result: null, actions_taken: null, recommendation: null, criticality_rating: null,
    agency_rating: null, guard_rating: null, cctv_requested: null, cctv_given_to_police: null, cctv_form_url: null,
    photo_urls: null, video_urls: null, latitude: null, longitude: null, resolution_notes: null, reviewer_notes: null,
    email_recipients: null, last_emailed_at: '2026-09-02T02:00:00Z', last_emailed_by: null, last_email_recipients: null, last_email_error: null,
  }
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is']) chain[m] = () => chain
  chain.maybeSingle = async () => ({ data: full, error: null })
  return { createClient: () => ({ from: () => chain, storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: '' } }) }) } }) }
})

import IncidentViewSheet from '../IncidentViewSheet'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const row = {
  id: 'i1', incident_ref: 'CI-1', risk_category: 'green', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', status: 'email_sent',
  review_status: 'reviewed', is_resolved: false, resolved_at: null, sa_id: null, detachment_id: null,
  detachments: null, security_assistants: null, assigned_to: null, owner: null, submitted_by: 'u1',
}
const autoWith = (email: string) => ({
  to: [], detachmentEmail: null, clientRecipients: [], clientCc: [], clientBcc: [], saOps: [], invalid: [],
  bounced: [{ email, occurredAt: '2026-09-03T00:00:00Z', reason: null }],
})

async function mountShowAndResend() {
  await act(async () => {
    render(
      <IncidentViewSheet
        {...({
          open: true, onOpenChange: vi.fn(), row, orderedIds: ['i1'], onNavigate: vi.fn(), isAdmin: true, userId: 'u1',
          notificationEmails: 'a@x.com', nowMs: Date.parse('2026-09-10T00:00:00Z'),
        } as unknown as React.ComponentProps<typeof IncidentViewSheet>)}
      />,
    )
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Show' }))
  expect(await screen.findByTestId('bounced')).toHaveTextContent('old@x.co')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resend Email' })) })
}

beforeEach(() => {
  stubPing()
  vi.clearAllMocks()
  // clearAllMocks keeps queued once-values (incl. a never-resolving one) — drop them so no test leaks into the next.
  auto.mockReset()
  resend.mockReset()
  auto.mockResolvedValueOnce(autoWith('old@x.co'))
})

describe('IncidentViewSheet — auto recipients / bounce warnings after a send', () => {
  it('re-reads them after a resend, keeping the old ones on screen while the read is in flight', async () => {
    let release!: (v: unknown) => void
    auto.mockImplementationOnce(() => new Promise((r) => { release = r }))
    resend.mockResolvedValueOnce({ success: true })
    await mountShowAndResend()
    await waitFor(() => expect(auto).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('bounced')).toHaveTextContent('old@x.co') // no blank / unmount mid-read
    await act(async () => { release(autoWith('new@x.co')) })
    expect(screen.getByTestId('bounced')).toHaveTextContent('new@x.co')
  })

  it('a failed re-read keeps what is on screen and logs [delivery-status]', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    auto.mockRejectedValueOnce(new Error('network'))
    resend.mockResolvedValueOnce({ success: true })
    await mountShowAndResend()
    await waitFor(() => expect(err).toHaveBeenCalledWith('[delivery-status] auto-recipient re-read failed', expect.any(Error)))
    expect(screen.getByTestId('bounced')).toHaveTextContent('old@x.co')
    err.mockRestore()
  })

  it('hands the form the "could not check" flag, and a later successful read clears it', async () => {
    auto.mockReset()
    auto.mockResolvedValueOnce({ ...autoWith('old@x.co'), bounceCheckFailed: true })
    auto.mockResolvedValueOnce(autoWith('new@x.co'))
    resend.mockResolvedValueOnce({ success: true })
    await act(async () => {
      render(
        <IncidentViewSheet
          {...({
            open: true, onOpenChange: vi.fn(), row, orderedIds: ['i1'], onNavigate: vi.fn(), isAdmin: true, userId: 'u1',
            notificationEmails: 'a@x.com', nowMs: Date.parse('2026-09-10T00:00:00Z'),
          } as unknown as React.ComponentProps<typeof IncidentViewSheet>)}
        />,
      )
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Show' }))
    expect(await screen.findByTestId('check-failed')).toHaveTextContent('true') // the lookup failed on load
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resend Email' })) })
    await waitFor(() => expect(screen.getByTestId('check-failed')).toHaveTextContent('false')) // re-read succeeded
  })

  it('a refusal before any write ({ error } without wrote) does not re-read', async () => {
    resend.mockResolvedValueOnce({ error: 'Admin access required.' })
    await mountShowAndResend()
    expect(await screen.findByText('Admin access required.')).toBeInTheDocument()
    expect(auto).toHaveBeenCalledTimes(1)
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
