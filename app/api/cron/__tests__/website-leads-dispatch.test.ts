import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// website-leads-dispatch x the per-recipient email retry queue (#2288): how a partly-accepted lead alert is stamped and queued.

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(), enqueue: vi.fn(), stamps: [] as string[], leadCreatedAt: '' as string,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/cron-health/registry', () => ({ websiteLeadsDispatch: { key: 'website-leads-dispatch' } }))
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_c: unknown, handler: (sb: unknown) => unknown) => () => handler(fakeSb()) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-retry', () => ({ enqueueEmailRetry: h.enqueue }))
vi.mock('@/lib/notifications/email-recipients', () => ({ audienceEmailsForKind: async () => ['a@x.ph', 'b@x.ph'] }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ email_fanout_cap: null }) }))
vi.mock('@/lib/notifications/fanout-cap', () => ({ fanoutCapExceeded: () => false, logCappedBlast: async () => {} }))
vi.mock('@/lib/sms/send', () => ({ sendSms: async () => ({ ok: false }) }))

function fakeSb() {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      let op = 'select'
      for (const m of ['select', 'is', 'order', 'in']) q[m] = () => q
      q.update = () => { op = 'update'; return q }
      q.maybeSingle = async () => ({ data: null, error: null })
      q.eq = (_c: string, id: string) => { if (op === 'update' && table === 'website_applications') h.stamps.push(id); return q }
      q.limit = async () => table === 'website_applications'
        ? { data: [{ id: 'app-1', created_at: h.leadCreatedAt, full_name: 'Test Applicant', mobile: '0000', position: 'Guard', experience: '', meta: {} }], error: null }
        : { data: [], error: null }
      // registry read resolves on the awaited .in()
      if (table === 'notification_registry') {
        q.in = async () => ({ data: [{ key: 'website.new_application', enabled: true, channels: ['email'] }, { key: 'website.new_inquiry', enabled: true, channels: ['email'] }], error: null })
      }
      return q
    },
  }
}

import { GET } from '../website-leads-dispatch/route'
const run = async () => (GET as unknown as () => Promise<Record<string, unknown>>)()

beforeEach(() => {
  vi.clearAllMocks()
  h.stamps = []
  h.leadCreatedAt = new Date(Date.now() - 5 * 60_000).toISOString()
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'b@x.ph' ? { ok: false, error: 'Resend 500: boom' } : { ok: true })
  h.enqueue.mockResolvedValue(true)
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('website-leads-dispatch partial send', () => {
  // Failure caught (R1-B2): the lead email carried no key, so a lost response + retry mailed a recipient twice.
  it('every lead email carries a stable idempotency key per recipient', async () => {
    await run()
    const keys = h.sendEmail.mock.calls.map((c) => c[0].idempotencyKey as string)
    expect(keys[0]).toMatch(/^lead:website\.new_application:app-1:a@x\.ph:/)
    expect(keys[1]).toMatch(/^lead:website\.new_application:app-1:b@x\.ph:/)
  })
  // Failure caught (R1-B5): a retry queued for a lead 55 minutes old would first fire after the 60-minute instant window.
  it('queues the failed recipient with the lead\'s own deadline (created_at + 60 min), not the generic 24 h', async () => {
    const created = new Date(h.leadCreatedAt).getTime()
    await run()
    const [, , opts] = h.enqueue.mock.calls.find((c) => c[0].to === 'b@x.ph')!
    expect((opts.expiresAt as Date).getTime()).toBe(created + 60 * 60_000)
  })
  // Failure caught (R1-B3): the lead was stamped before the failed recipient was queued; a failed insert then lost that recipient for good.
  it('stamps the lead only after the failed recipient is queued; a failed queue insert leaves the lead unstamped for the next dispatch', async () => {
    await run()
    expect(h.stamps).toEqual(['app-1'])

    h.stamps = []
    h.enqueue.mockResolvedValue(false)
    const res = await run()
    expect(h.stamps).toEqual([])
    expect(res).toMatchObject({ sent: 0, failed: 1 })
  })
})
