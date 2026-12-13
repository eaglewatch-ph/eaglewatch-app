import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, act, cleanup, waitFor, fireEvent } from '@testing-library/react'

// updateIncidentStatus no longer revalidatePath()s, so the sheet's router.refresh() is the
// ONLY repaint. The wrapper feeds useActionState, so a rejected call must come back as an
// error STATE (never escape into the error boundary) and still repaint once: a lost response
// can follow a real write. A failed review send rolls the incident back and returns
// `{ error, wrote }` — rows changed, so repaint, but stay on this incident.
const { updateStatus, refresh, push, toast, statusRef, reads } = vi.hoisted(() => ({
  // how many times the sheet read its own incident (client-fetched detail block)
  reads: { count: 0 },
  updateStatus: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
  statusRef: { action: null as null | ((prev: object, fd: FormData) => Promise<unknown>) },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useShortcutSection: () => {} }))
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  // Like the real SheetContent (Radix): an open role="dialog" marked data-slot="sheet-content".
  SheetContent: ({ children }: { children: React.ReactNode }) => <div role="dialog" data-state="open" data-slot="sheet-content">{children}</div>,
  SheetHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/components/reports/ResendEmailForm', () => ({ default: () => null }))
vi.mock('@/components/reports/StatusActions', () => ({
  default: (p: { action: (prev: object, fd: FormData) => Promise<unknown> }) => { statusRef.action = p.action; return <div data-testid="status-actions" /> },
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/CiShareLinkDialog', () => ({ CiShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/CiLiveLinkChip', () => ({ CiLiveLinkChip: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/DeliveryBadge', () => ({ DeliveryBadge: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  updateIncidentStatus: updateStatus,
  resendIncidentEmail: vi.fn(),
  getIncidentAutoRecipients: vi.fn().mockResolvedValue({ to: [] }),
  getIncidentDeliveryStatus: vi.fn().mockResolvedValue({}),
}))
vi.mock('@/lib/supabase/client', () => {
  const full = {
    id: 'i1', who_text: null, what_text: null, when_text: null, where_text: null, why_text: null, how_text: null,
    investigation_result: null, actions_taken: null, recommendation: null, criticality_rating: null,
    agency_rating: null, guard_rating: null, cctv_requested: null, cctv_given_to_police: null, cctv_form_url: null,
    photo_urls: null, video_urls: null, latitude: null, longitude: null, resolution_notes: null, reviewer_notes: null,
    email_recipients: null, last_emailed_at: null, last_emailed_by: null, last_email_recipients: null, last_email_error: null,
  }
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is']) chain[m] = () => chain
  chain.maybeSingle = () => { reads.count += 1; return Promise.resolve({ data: full, error: null }) }
  return { createClient: () => ({ from: () => chain, storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: '' } }) }) } }) }
})

import IncidentViewSheet from '../IncidentViewSheet'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const row = {
  id: 'i1', incident_ref: 'CI-1', risk_category: 'green', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', status: 'unresolved',
  review_status: 'pending', is_resolved: false, resolved_at: null, sa_id: null, detachment_id: null,
  detachments: null, security_assistants: null, assigned_to: null, owner: null, submitted_by: 'u1',
}

async function mount(onNavigate = vi.fn(), onOpenChange = vi.fn()) {
  await act(async () => {
    render(
      <IncidentViewSheet
        {...({
          open: true, onOpenChange, row, orderedIds: ['i0', 'i1', 'i2'], onNavigate, isAdmin: true, userId: 'u1',
          notificationEmails: '', nowMs: Date.parse('2026-09-10T00:00:00Z'),
        } as unknown as React.ComponentProps<typeof IncidentViewSheet>)}
      />,
    )
  })
  // wait for the lazy detail load to render StatusActions
  await vi.waitFor(() => expect(statusRef.action).not.toBeNull())
  return { onNavigate, onOpenChange }
}
const fd = (to = 'resolved') => { const f = new FormData(); f.set('new_status', to); return f }

beforeEach(() => { stubPing(); vi.clearAllMocks(); statusRef.action = null; reads.count = 0 })

describe('IncidentViewSheet status wrapper (StatusActions action)', () => {
  it('success with a status change: refreshes ONCE and auto-advances to the next incident', async () => {
    updateStatus.mockResolvedValueOnce({ success: true })
    const { onNavigate } = await mount()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd('resolved')) })
    expect(updateStatus).toHaveBeenCalledWith('i1', {}, expect.any(FormData))
    expect(res).toEqual({ success: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onNavigate).toHaveBeenCalledWith('i2')
  })

  it('success WITHOUT a status change (notes saved): ONE refresh, no navigation, and the sheet re-reads its client-fetched detail', async () => {
    updateStatus.mockResolvedValueOnce({ success: true })
    const { onNavigate } = await mount()
    expect(reads.count).toBe(1)
    await act(async () => { await statusRef.action!({}, fd('unresolved')) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onNavigate).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(reads.count).toBe(2))
  })

  it('returned { error } (refused): handed back untouched, no refresh, no navigation', async () => {
    updateStatus.mockResolvedValueOnce({ error: 'Not allowed' })
    const { onNavigate } = await mount()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd()) })
    expect(res).toEqual({ error: 'Not allowed' })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('failed review send ({ error, wrote }): ONE refresh, no navigation, error handed back', async () => {
    const failed = { error: 'The email could not be sent (x). The incident is back in Resolved — fix the problem and try again.', wrote: true }
    updateStatus.mockResolvedValueOnce(failed)
    const { onNavigate, onOpenChange } = await mount()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd('email_sent')) })
    expect(res).toEqual(failed)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('REJECTION (the email may have gone out): does not escape, returns a short error state, ONE refresh, no navigation', async () => {
    updateStatus.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const { onNavigate, onOpenChange } = await mount()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd('email_sent')) })
    expect(res).toEqual({ error: 'Status change failed — check your connection and try again.' })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    // the email may have been sent: the sheet's own client-fetched detail is re-read too
    await vi.waitFor(() => expect(reads.count).toBe(2))
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

// ArrowLeft/Right step the sheet to the neighbouring incident. A dialog opened OVER the sheet
// (email preview, also opened from the inline resend form; status confirm; share link) must suspend that: stepping unmounts the dialog
// and loses the half-finished action. The sheet itself being an open dialog must NOT suspend it.
describe('IncidentViewSheet arrow navigation vs nested dialogs', () => {
  afterEach(() => { document.querySelectorAll('[data-test-nested]').forEach((n) => n.remove()) })

  it('sheet open alone: ArrowRight / ArrowLeft step to the next / previous incident (a fix must not just disable navigation)', async () => {
    const { onNavigate } = await mount()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(onNavigate).toHaveBeenLastCalledWith('i2')
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(onNavigate).toHaveBeenLastCalledWith('i0')
  })

  it.each([
    ['a hand-rolled aria-modal dialog (email preview / status confirm)', '<div role="dialog" aria-modal="true"></div>'],
    ['an open Radix dialog (share link)', '<div role="dialog" data-state="open"></div>'],
  ])('%s over the sheet: arrow keys do NOT step to another incident (it would unmount the dialog)', async (_n, html) => {
    const { onNavigate } = await mount()
    const host = document.body.appendChild(document.createElement('div'))
    host.setAttribute('data-test-nested', '')
    host.innerHTML = html
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(onNavigate).not.toHaveBeenCalled()
  })
})
