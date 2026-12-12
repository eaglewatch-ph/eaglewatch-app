import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, act, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// wrappedResendAction feeds ResendEmailForm's useActionState, so a rejected
// resendIncidentEmail (network drop, deploy) must come back as an error STATE — thrown, it
// would reach the error boundary and replace the whole sheet. The REAL ResendEmailForm runs
// here so the assertion is on the text a person actually reads.
//
// resendIncidentEmail writes before it can fail (it upserts notification_settings, then the
// send writes last_emailed_*), so a lost response can follow a real write: repaint ONCE.
const { resend, refresh, push, toast, breadcrumb, db } = vi.hoisted(() => ({
  // what the sheet's own client-side read of the incident returns for last_email_error
  db: { lastEmailError: null as string | null, hold: null as Promise<void> | null },
  resend: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
  breadcrumb: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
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
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles', () => ({ default: () => null }))
vi.mock('@/components/reports/StatusActions', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/CiShareLinkDialog', () => ({ CiShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/CiLiveLinkChip', () => ({ CiLiveLinkChip: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/DeliveryBadge', () => ({ DeliveryBadge: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  updateIncidentStatus: vi.fn(),
  resendIncidentEmail: resend,
  getIncidentAutoRecipients: vi.fn().mockResolvedValue({ to: [] }),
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
  chain.maybeSingle = async () => { if (db.hold) await db.hold; return { data: { ...full, last_email_error: db.lastEmailError }, error: null } }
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
const MSG = 'Resend failed — check your connection and try again. The email may already have been sent.'

async function mountAndSubmit() {
  await act(async () => {
    render(
      <IncidentViewSheet
        {...({
          open: true, onOpenChange: vi.fn(), row, orderedIds: ['i0', 'i1', 'i2'], onNavigate: vi.fn(), isAdmin: true, userId: 'u1',
          notificationEmails: 'a@x.com', nowMs: Date.parse('2026-09-10T00:00:00Z'),
        } as unknown as React.ComponentProps<typeof IncidentViewSheet>)}
      />,
    )
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Show' }))
  const submit = await screen.findByRole('button', { name: 'Resend Email' })
  await act(async () => { fireEvent.click(submit) })
}

beforeEach(() => {
  stubPing()
  vi.clearAllMocks()
  db.lastEmailError = null
  db.hold = null
})

describe('IncidentViewSheet resend wrapper (ResendEmailForm action)', () => {
  it('REJECTION (the settings/send may have been written): shows the message in the form, ONE refresh, no escape', async () => {
    resend.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await mountAndSubmit()
    expect(await screen.findByText(MSG)).toBeInTheDocument()
    expect(screen.getAllByText(MSG)).toHaveLength(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'incident-sheet:resend')
    // the sheet is still mounted (an error-boundary fall-through would have unmounted the form)
    expect(screen.getByRole('button', { name: 'Resend Email' })).toBeInTheDocument()
    // an escaped rejection would fail the run itself (vitest reports an unhandled rejection as an error)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  })

  it('REJECTION with the server unreachable (h34): the message stays in the form, no router.refresh, the connection toast shows', async () => {
    stubPing({ reachable: false })
    resend.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await mountAndSubmit()
    expect(await screen.findByText(MSG)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeInTheDocument()
  })

  // resendIncidentEmail has no revalidatePath and writes notification_settings + last_emailed_*:
  // every settled call that may have written must repaint exactly once.
  it('success: toast and ONE refresh (the action does not revalidate)', async () => {
    resend.mockResolvedValueOnce({ success: true })
    await mountAndSubmit()
    expect(await screen.findByText('Email resent successfully.')).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Email resent.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('success with emailError (saved, not delivered): error toast and ONE refresh', async () => {
    resend.mockResolvedValueOnce({ success: true, emailError: 'mailbox full' })
    await mountAndSubmit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Resend could not be delivered: mailbox full')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('success: the sheet quietly re-reads the incident, so Last Emailed shows the new delivery state (a router.refresh alone never reaches this client-fetched block)', async () => {
    let release!: () => void
    resend.mockImplementationOnce(async () => {
      db.lastEmailError = 'Mailbox full'
      db.hold = new Promise<void>((r) => { release = r }) // keep the re-read in flight
      return { success: true, emailError: 'Mailbox full' }
    })
    await mountAndSubmit()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // while the re-read is in flight: no Loading… flash, the form and its own result message stay put
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.getByText(/Saved, but the email could/)).toBeInTheDocument()
    expect(screen.queryByText('Email delivery failed')).toBeNull()
    await act(async () => { release() })
    expect(await screen.findByText('Email delivery failed')).toBeInTheDocument()
    expect(screen.getByText('Mailbox full', { selector: 'p.text-red-700' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resend Email' })).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('returned { error } from a gate BEFORE any write: handed back untouched, no refresh', async () => {
    resend.mockResolvedValueOnce({ error: 'Admin access required.' })
    await mountAndSubmit()
    expect(await screen.findByText('Admin access required.')).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('returned { error, wrote } AFTER the settings upsert (incident not found / no recipients): ONE refresh', async () => {
    resend.mockResolvedValueOnce({ error: 'Add at least one recipient (all groups are off and the To box is empty).', wrote: true })
    await mountAndSubmit()
    expect(await screen.findByText(/Add at least one recipient/)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
