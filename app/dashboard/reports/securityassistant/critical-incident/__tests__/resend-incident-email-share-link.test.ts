// dispatchIncidentEmail → resolveIncidentShareLink wiring (#5 proved at the action level).
// resolveIncidentShareLink has its own unit tests, but nothing else proves the action passes the
// client-side CC / BCC address lists into it: deleting the spread would leave every other test green.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  incident: null as Record<string, unknown> | null,
  deliveryAvailable: vi.fn(async () => true),
  ensure: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(async () => {}),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: h.audit }))
vi.mock('@/lib/notifications/email', () => ({ emailDeliveryAvailable: h.deliveryAvailable }))
vi.mock('@/lib/critical-incidents/ensure-share-link', () => ({ ensureCiShareLinkForEmail: h.ensure }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: h.send }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: async (name: string) => ({ data: name === 'ci_claim_email_send' ? [{ outcome: 'won', token: 'tok' }] : true, error: null }),
    storage: { from: () => ({ getPublicUrl: (p: string) => ({ data: { publicUrl: p } }) }) },
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'in', 'or', 'update', 'upsert']) chain[m] = () => chain
      chain.single = async () => ({ data: table === 'profiles' ? { status: 'active', roles: ['admin'] } : h.incident })
      chain.maybeSingle = async () => ({ data: { value: '' } }) // app_settings: always-notify mailbox off
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(res)
      return chain
    },
  }),
}))

import { resendIncidentEmail } from '../actions'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }

// The client has NO To recipients; its only address is a standing BCC.
const incident = {
  id: 'i1', submitted_by: 'u2', risk_category: 'low', incident_date: '2026-10-05', created_at: '2026-10-05T00:00:00Z',
  photo_urls: [], video_urls: [], cctv_form_url: null,
  detachments: {
    name: 'Store 1', email: null, client_email_recipients: [], client_id: 'c1',
    clients: { client_email_recipients: [], client_email_cc: [], client_email_bcc: ['audit@client.ph'] },
  },
  security_assistants: { full_name: 'SA One' },
}

beforeEach(() => {
  vi.clearAllMocks()
  h.incident = incident
  h.deliveryAvailable.mockResolvedValue(true)
  h.ensure.mockResolvedValue({ url: 'https://x/t', expiresAt: 'e', minted: true })
  h.send.mockResolvedValue({ ok: true })
})

describe('resendIncidentEmail: public share link for a client reachable only by standing BCC', () => {
  it('delivery available → the link is ensured and rides the email', async () => {
    const r = await resendIncidentEmail('i1', {}, fd({ notification_emails: 'ops@eaglewatch.ph' }))
    expect(r).toEqual({ success: true })
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ bccEmails: ['audit@client.ph'], shareUrl: 'https://x/t' }))
    expect(h.ensure).toHaveBeenCalledWith('i1', 'u1')
    // Catches: a chain method missing from the mock throwing inside the post-send bookkeeping try block, which swallows it and
    // silently skips the recipient snapshot + audit event (every other assertion here stays green).
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: expect.stringContaining('email_sent'), resourceId: 'i1' }))
  })
  it('delivery unavailable (flag off / no key / paused) → never mints', async () => {
    h.deliveryAvailable.mockResolvedValue(false)
    await resendIncidentEmail('i1', {}, fd({ notification_emails: 'ops@eaglewatch.ph' }))
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ shareUrl: null }))
  })
})

describe('resendIncidentEmail: the files and the deadline of the send', () => {
  // Failure caught: a stored string that is not one of the incident's own files reaches the client's email.
  it('passes no stored string of another kind to the send', async () => {
    h.incident = {
      ...incident,
      photo_urls: ['https://example.test/a.png', '/icons/a.png', 'data:image/png;base64,AA'],
      video_urls: ['intent://scan/#Intent;end'],
      cctv_form_url: 'javascript:alert(1)',
    }
    await resendIncidentEmail('i1', {}, fd({ notification_emails: 'ops@eaglewatch.ph' }))
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      photoUrls: [], attachments: [], photosRefused: 3, photosMissing: 0, videoCount: 0, cctvForm: 'missing', staffOnly: false,
    }))
    expect(JSON.stringify(h.send.mock.calls[0][0])).not.toMatch(/example\.test|icons|intent:|javascript:|data:image/)
  })

  // Failure caught: the deadline is the send claim's (8 minutes), so a slow or rate-limited provider holds the send past the
  // action's own limit and its outcome is never recorded.
  it('ends provider attempts 25 s before the action limit', async () => {
    const before = Date.now()
    await resendIncidentEmail('i1', {}, fd({ notification_emails: 'ops@eaglewatch.ph' }))
    const { notAfter } = h.send.mock.calls[0][0] as { notAfter: number }
    expect(notAfter).toBeGreaterThanOrEqual(before + 275_000)
    expect(notAfter).toBeLessThanOrEqual(Date.now() + 275_000)
  })
})
