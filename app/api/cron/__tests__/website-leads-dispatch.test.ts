import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// website-leads-dispatch x the per-recipient email retry queue (#2288): how a partly-accepted lead alert is stamped and queued.

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(), enqueue: vi.fn(), sendSms: vi.fn(), stamps: [] as string[], leadCreatedAt: '' as string,
  smsRecipient: '' as string, smsedAt: null as string | null, smsStampError: null as unknown,
  // the database already holds a claim the lead snapshot does not show (another run got there first)
  claimBlocked: false, releaseError: null as unknown,
  claims: [] as Array<{ at: unknown; filters: Array<[string, unknown]> }>, releases: [] as Array<{ filters: Array<[string, unknown]> }>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/cron-health/registry', () => ({ websiteLeadsDispatch: { key: 'website-leads-dispatch' } }))
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_c: unknown, handler: (sb: unknown) => unknown) => () => handler(fakeSb()) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-retry', () => ({ enqueueEmailRetry: h.enqueue }))
vi.mock('@/lib/notifications/email-recipients', () => ({ audienceEmailsForKind: async () => ['a@x.ph', 'b@x.ph'] }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ email_fanout_cap: null }) }))
vi.mock('@/lib/notifications/fanout-cap', () => ({ fanoutCapExceeded: () => false, logCappedBlast: async () => {} }))
vi.mock('@/lib/sms/send', () => ({ sendSms: h.sendSms }))

// The lead-SMS claim (alert_smsed_at set, guarded by IS NULL) and its release (set back to null, guarded by the claim time),
// simulated as the database would answer them.
function smsUpdate(payload: Record<string, unknown>) {
  const filters: Array<[string, unknown]> = []
  const isClaim = payload.alert_smsed_at !== null
  if (isClaim) h.claims.push({ at: payload.alert_smsed_at, filters }); else h.releases.push({ filters })
  const settle = () => {
    if (isClaim) {
      if (h.smsStampError) return { data: null, error: h.smsStampError }
      if (h.claimBlocked || h.smsedAt !== null) return { data: [], error: null }
      h.smsedAt = payload.alert_smsed_at as string
      return { data: [{ id: 'app-1' }], error: null }
    }
    if (h.releaseError) return { error: h.releaseError }
    if (filters.some(([c, v]) => c === 'alert_smsed_at' && v === h.smsedAt)) h.smsedAt = null
    return { error: null }
  }
  const chain: Record<string, unknown> = {
    eq: (c: string, v: unknown) => { filters.push([c, v]); return chain },
    is: (c: string, v: unknown) => { filters.push([c, v]); return chain },
    select: () => chain,
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(settle()).then(res, rej),
  }
  return chain
}

function fakeSb() {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      let op = 'select'
      for (const m of ['select', 'is', 'order', 'in']) q[m] = () => q
      q.update = (p: Record<string, unknown>) => {
        if ('alert_smsed_at' in p) return smsUpdate(p)
        op = 'update'; return q
      }
      q.maybeSingle = async () => ({ data: table === 'app_settings' && h.smsRecipient ? { value: h.smsRecipient } : null, error: null })
      q.eq = (_c: string, id: string) => {
        if (op === 'update' && table === 'website_applications') h.stamps.push(id)
        return q
      }
      q.limit = async () => table === 'website_applications'
        ? { data: [{ id: 'app-1', created_at: h.leadCreatedAt, full_name: 'Test Applicant', mobile: '0000', position: 'Guard', experience: '', meta: {}, alert_smsed_at: h.smsedAt }], error: null }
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
  h.smsRecipient = ''; h.smsedAt = null; h.smsStampError = null
  h.claimBlocked = false; h.releaseError = null; h.claims = []; h.releases = []
  h.sendSms.mockResolvedValue({ ok: true })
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

describe('website-leads-dispatch lead SMS (#3117)', () => {
  beforeEach(() => { h.smsRecipient = '+10000000000' })
  // Failure caught: the retry-queue insert for a partly-accepted lead was refused, the lead was left unstamped and the run moved on without the SMS;
  // if the lead then went stale the SMS was never attempted. The SMS has its own stamp, so it fires once per fresh lead whatever the email did.
  it('a refused retry-queue insert still sends the SMS once; the next run does not send it again', async () => {
    h.enqueue.mockResolvedValue(false)
    await run()
    expect(h.sendSms).toHaveBeenCalledTimes(1)
    expect(h.smsedAt).not.toBeNull()
    await run()   // the lead is still unstamped for email (it retries), but its SMS is stamped
    expect(h.sendSms).toHaveBeenCalledTimes(1)
  })
  // Failure caught: when every email send was unsuccessful the lead's SMS never fired at all.
  it('every email send unsuccessful: the SMS still goes out, once', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    await run(); await run()
    expect(h.sendSms).toHaveBeenCalledTimes(1)
  })
  // Failure caught: a normal accepted email re-sent the SMS on a later run of the same lead.
  it('an accepted email sends the SMS once', async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    await run(); await run()
    expect(h.sendSms).toHaveBeenCalledTimes(1)
  })
  // Failure caught: a lead past the instant window got a late "new lead" SMS.
  it('a stale lead gets no SMS', async () => {
    h.leadCreatedAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
    await run()
    expect(h.sendSms).not.toHaveBeenCalled()
  })
  // Failure caught: the SMS stamp's own error was ignored, so a lost stamp went unnoticed.
  it('a stamp the database refused is logged with a constant message', async () => {
    h.smsStampError = { code: 'XX000' }
    await run()
    expect(console.error).toHaveBeenCalledWith('[leads-dispatch] sms stamp was refused', expect.objectContaining({ id: 'app-1' }))
  })
  // Failure caught (#139): two overlapping dispatch runs both saw alert_smsed_at null in their snapshot and both texted the lead.
  it('a claim that gets no row back (another run holds it) sends no SMS', async () => {
    h.claimBlocked = true
    const res = await run()
    expect(h.claims).toHaveLength(1)
    expect(h.claims[0].filters).toContainEqual(['alert_smsed_at', null])
    expect(h.sendSms).not.toHaveBeenCalled()
    expect(res).toMatchObject({ sms: 0 })
  })
  // Failure caught (#139): an SMS the provider refused stayed claimed, so the lead was never texted at all.
  it('an unsuccessful SMS gives the claim back, guarded by the claim time, and is not counted as sent', async () => {
    h.sendSms.mockResolvedValue({ ok: false, error: 'provider down', delivery: 'not_sent' })
    const res = await run()
    expect(h.releases).toHaveLength(1)
    expect(h.releases[0].filters).toContainEqual(['alert_smsed_at', h.claims[0].at])
    expect(h.releases[0].filters).toContainEqual(['id', 'app-1'])
    expect(h.smsedAt).toBeNull()
    expect(res).toMatchObject({ sms: 0 })
  })
  // Failure caught (#148): a thrown fetch (reply lost after the provider accepted the text) released the claim, so a
  // later run texted the same lead a second time.
  it('an SMS whose outcome is unknown keeps the claim, is not counted, and a second run does not text again', async () => {
    h.sendSms.mockResolvedValue({ ok: false, error: 'fetch failed', delivery: 'unknown' })
    const res = await run()
    expect(h.releases).toHaveLength(0)
    expect(h.smsedAt).not.toBeNull()
    expect(res).toMatchObject({ sms: 0 })
    expect(console.error).toHaveBeenCalledWith('[leads-dispatch] sms outcome unknown — claim kept, not retried', { id: 'app-1' })
    await run()
    expect(h.sendSms).toHaveBeenCalledTimes(1)
  })
  // Failure caught (#139): a release the database refused went unnoticed.
  it('a refused release is logged with a constant message', async () => {
    h.sendSms.mockResolvedValue({ ok: false, error: 'provider down', delivery: 'not_sent' })
    h.releaseError = { code: 'XX000' }
    await run()
    expect(console.error).toHaveBeenCalledWith('[leads-dispatch] sms claim release was refused', expect.objectContaining({ id: 'app-1' }))
  })
})
