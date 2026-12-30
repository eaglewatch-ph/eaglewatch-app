// The two bulk send actions read the email-pause / delivery setting ONCE per request, not once per
// incident — while still ensuring a share link for every incident that has a client on it.
// emailDeliveryAvailable is mocked, so React cache() plays no part: this pins the explicit onceAsync.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  deliveryAvailable: vi.fn(async () => true),
  ensure: vi.fn(),
  send: vi.fn(),
  rpc: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email', () => ({ emailDeliveryAvailable: h.deliveryAvailable }))
vi.mock('@/lib/critical-incidents/ensure-share-link', () => ({ ensureCiShareLinkForEmail: h.ensure }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: h.send }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: async (name: string) => {
      h.rpc(name)
      return { data: name === 'ci_claim_email_send' ? [{ outcome: 'won', token: 'tok' }] : true, error: null }
    },
    storage: { from: () => ({ getPublicUrl: (p: string) => ({ data: { publicUrl: p } }) }) },
    from: (table: string) => {
      // Self-returning proxy chain: every builder method returns the chain, and awaiting it resolves the rows.
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'in', 'order', 'limit', 'update', 'insert', 'upsert', 'range', 'gt']) chain[m] = () => chain
      chain.single = async () => ({ data: table === 'profiles' ? { status: 'active', roles: ['admin'] } : null })
      chain.maybeSingle = async () => ({ data: { value: '' } }) // app_settings: always-notify mailbox off
      chain.then = (res: (v: unknown) => unknown) =>
        Promise.resolve({ data: table === 'sa_critical_incidents' ? h.rows : null, error: null }).then(res)
      return chain
    },
  }),
}))

import { bulkResendIncidentEmail, bulkUpdateIncidentStatus } from '../actions'

const mkRow = (id: string, status: string) => ({
  id, status, submitted_by: 'u2', risk_category: 'low', incident_date: '2026-10-05', created_at: '2026-10-05T00:00:00Z',
  photo_urls: [], video_urls: [], cctv_form_url: null,
  detachments: {
    name: `Store ${id}`, email: null, client_email_recipients: ['c@client.ph'], client_id: 'c1',
    clients: { client_email_recipients: [], client_email_cc: [], client_email_bcc: [] },
  },
  security_assistants: { full_name: 'SA One' },
})

beforeEach(() => {
  vi.clearAllMocks()
  h.deliveryAvailable.mockResolvedValue(true)
  h.ensure.mockResolvedValue({ url: 'https://x/t', expiresAt: 'e', minted: false })
  h.send.mockResolvedValue({ ok: true })
})

describe('bulk incident emails read the delivery setting once per request', () => {
  it('bulkResendIncidentEmail: 3 incidents → 1 delivery read, 3 link ensures', async () => {
    h.rows = ['a', 'b', 'c'].map((id) => mkRow(id, 'email_sent'))
    const r = await bulkResendIncidentEmail(['a', 'b', 'c'], 'ops@eaglewatch.ph')
    expect(r).toEqual({ ok: true, processed: 3, skipped: 0, failed: 0, skippedNoRecipients: 0, failedIds: [] })
    expect(h.deliveryAvailable).toHaveBeenCalledTimes(1)
    expect(h.ensure).toHaveBeenCalledTimes(3)
  })
  it('bulkUpdateIncidentStatus (email_sent): 3 incidents → 1 delivery read, 3 link ensures', async () => {
    h.rows = ['a', 'b', 'c'].map((id) => mkRow(id, 'resolved'))
    const r = await bulkUpdateIncidentStatus(['a', 'b', 'c'], 'email_sent', 'ops@eaglewatch.ph')
    expect(r).toEqual({ ok: true, processed: 3, skipped: 0, failed: 0, skippedNoRecipients: 0, rollbackFailed: 0, failedIds: [] })
    expect(h.deliveryAvailable).toHaveBeenCalledTimes(1)
    expect(h.ensure).toHaveBeenCalledTimes(3)
  })
})

// Failure caught: a bulk run claims rows until the action is killed, leaving one claimed and half sent with no word of the rest.
describe('bulk incident emails stop before the action runs out of time', () => {
  it.each([
    ['resend', 'email_sent', () => bulkResendIncidentEmail(['a', 'b', 'c', 'd'], 'ops@eaglewatch.ph')],
    ['review', 'resolved', () => bulkUpdateIncidentStatus(['a', 'b', 'c', 'd'], 'email_sent', 'ops@eaglewatch.ph')],
  ])('%s: a slow provider leaves the rest not started and unclaimed', async (_name, status, run) => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    h.send.mockImplementation(async () => { now += 120_000; return { ok: true } })
    h.rows = ['a', 'b', 'c', 'd'].map((id) => mkRow(id, status))
    const r = await run()
    clock.mockRestore()
    expect(r).toMatchObject({ ok: true, processed: 2, failed: 0, notStarted: ['c', 'd'] })
    expect(h.rpc.mock.calls.filter(([name]) => name === 'ci_claim_email_send')).toHaveLength(2)
  })
})
