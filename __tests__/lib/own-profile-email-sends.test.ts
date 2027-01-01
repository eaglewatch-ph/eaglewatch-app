// @vitest-environment node
// The test mails an admin sends to themselves go to the address on their PROFILE, which can differ from the address they sign in
// with. Catches: a copy (above all the incident one, with its attachments) mailed to the other mailbox, or sent after the
// address could not be read.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const PROFILE = 'profile+synthetic@example.invalid'
const SIGN_IN = 'signin+synthetic@example.invalid'
const h = vi.hoisted(() => ({
  profileRead: { data: null as unknown, error: null as unknown, status: 200 },
  profileEq: vi.fn(),
  sendEmail: vi.fn(),
  sendIncidentEmail: vi.fn(),
}))

// A chain where every filter returns itself; awaiting it, or maybeSingle(), answers with `one` / `many`.
function chain(one: unknown, many: unknown = { data: [], error: null }, onEq: (...a: unknown[]) => void = () => {}) {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'is', 'in', 'order', 'limit', 'contains']) c[m] = () => c
  c.eq = (...a: unknown[]) => { onEq(...a); return c }
  c.maybeSingle = async () => one
  c.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(many).then(ok, bad)
  return c
}
const REGISTRY_ROW = { source: 'admin', key: 'k', enabled: true, channels: ['email'] }
const INCIDENT = {
  id: 'ci-1', submitted_by: null, risk_category: 'Theft', incident_date: '2026-11-10', created_at: '2026-11-10T01:00:00Z',
  resolved_at: null, detachments: null, security_assistants: null,
}

vi.mock('@/lib/auth', () => ({
  getAdminContext: async () => ({ userId: 'u-1', isSuperAdmin: true, email: SIGN_IN }),
  requireSaOrAdmin: vi.fn(),
  requireUser: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSettingsEditAction: async () => ({ ok: true }),
  requireSectionEdit: vi.fn(),
  requireSectionView: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isSuperAdmin: true }) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => false,
  createAdminClient: () => ({
    from: (t: string) => (t === 'profiles'
      ? chain(h.profileRead, undefined, h.profileEq)
      : chain({ data: REGISTRY_ROW, error: null }, { data: [REGISTRY_ROW], error: null })),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => chain({ data: t === 'sa_critical_incidents' ? INCIDENT : null, error: null }),
  }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail, emailDeliveryAvailable: () => true }))
vi.mock('@/lib/notifications/test-email', async (orig) => ({
  ...(await orig<typeof import('@/lib/notifications/test-email')>()),
  buildTestEmail: () => ({ subject: 's', html: 'h' }),
}))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: h.sendIncidentEmail }))
vi.mock('@/lib/critical-incidents/ensure-share-link', () => ({ ensureCiShareLinkForEmail: async () => null }))
vi.mock('@/lib/critical-incidents/incident-email-media', () => ({
  incidentEmailMediaForPreview: vi.fn(),
  incidentEmailMediaForSend: async () => ({ media: {}, attachments: [] }),
}))

import { sendDisciplineNudgeTestEmail } from '@/app/dashboard/admin/settings/actions'
import { sendTestNotificationEmail, sendAllTestEmails } from '@/app/dashboard/admin/notifications/settings/actions'
import { sendCiSettingsTestEmail } from '@/app/dashboard/reports/securityassistant/critical-incident/actions'

const SENDS: Array<[string, () => Promise<{ error?: string }>, () => unknown[]]> = [
  ['the discipline test mail', () => sendDisciplineNudgeTestEmail(), () => h.sendEmail.mock.calls.map((c) => c[0].to)],
  ['one notification test mail', () => sendTestNotificationEmail('admin' as never, 'k'), () => h.sendEmail.mock.calls.map((c) => c[0].to)],
  ['all notification test mails', () => sendAllTestEmails(), () => h.sendEmail.mock.calls.map((c) => c[0].to)],
  ['the incident copy', () => sendCiSettingsTestEmail(), () => h.sendIncidentEmail.mock.calls.flatMap((c) => c[0].recipientEmails)],
]

beforeEach(() => {
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 'test-key')
  h.profileRead = { data: { email: PROFILE }, error: null, status: 200 }
  h.profileEq.mockReset()
  h.sendEmail.mockReset().mockResolvedValue({ ok: true })
  h.sendIncidentEmail.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe.each(SENDS)('%s', (_name, send, recipients) => {
  it('goes to the profile address of the signed-in person', async () => {
    expect((await send()).error).toBeUndefined()
    expect(recipients()).toEqual([PROFILE])
    expect(h.profileEq).toHaveBeenCalledWith('id', 'u-1')
  })

  it('sends nothing when the address could not be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.profileRead = { data: null, error: null, status: 0 }
    expect((await send()).error).toBe("Couldn't read your email address. Nothing was sent. Try again.")
    expect(recipients()).toEqual([])
  })
})
