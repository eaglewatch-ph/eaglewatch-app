import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// website-leads-digest x the weekly/daily cadence slot (#2382): when the run holds the window cursor, the cadence claim must be given back.

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(), release: vi.fn(), audience: vi.fn(), capped: false, cursorWrites: [] as unknown[],
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/cron-health/registry', () => ({ websiteLeadsDigest: { key: 'website-leads-digest' } }))
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_c: unknown, handler: (sb: unknown) => unknown) => () => handler(fakeSb()) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async () => [{ id: 'l1', created_at: new Date(Date.now() - 3600_000).toISOString(), status: 'new', company: 'Synthetic Co', full_name: 'Test Applicant', meta: {} }],
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-recipients', () => ({ audienceEmailsForKind: h.audience }))
vi.mock('@/lib/notifications/fanout-cap', () => ({ fanoutCapExceeded: () => h.capped, logCappedBlast: async () => {} }))
vi.mock('@/lib/notifications/digest-cadence', () => ({
  digestCadenceGate: async () => ({ send: true }),
  releaseDigestCadence: h.release,
}))

function fakeSb() {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) q[m] = () => q
      q.maybeSingle = async () => ({
        data: table === 'notification_registry' ? { enabled: true, channels: ['email'], email_fanout_cap: null } : null, error: null,
      })
      q.upsert = async (row: unknown) => { h.cursorWrites.push(row); return { error: null } }
      return q
    },
  }
}

import { GET } from '../website-leads-digest/route'
const run = async () => (GET as unknown as () => Promise<Record<string, unknown>>)()

beforeEach(() => {
  vi.clearAllMocks()
  h.capped = false
  h.cursorWrites = []
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  vi.stubEnv('LEADS_INQUIRY_RECIPIENTS', '')
  vi.stubEnv('LEADS_APPLICATION_RECIPIENTS', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.audience.mockResolvedValue(['a@x.ph'])
  h.sendEmail.mockResolvedValue({ ok: true })
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('website-leads-digest cadence release', () => {
  // Failure caught: a funnel with no recipients configured held the cursor but kept the claimed cadence slot, so the next run read "cadence_held" (recorded ok) while nothing was ever sent.
  it('no recipients configured for either funnel: the cadence claim is given back once and the cursor stays', async () => {
    h.audience.mockResolvedValue(null)
    const res = await run()
    expect(res).toMatchObject({ advanced: false })
    expect(h.release).toHaveBeenCalledTimes(1)
    expect(h.release).toHaveBeenCalledWith('admin', 'website.leads_digest')
    expect(h.cursorWrites).toEqual([])
  })
  // Failure caught: a fan-out-capped digest held the cursor but kept the cadence slot (same silent "cadence_held" run).
  it('a fan-out-capped digest gives the cadence claim back', async () => {
    h.capped = true
    const res = await run()
    expect(res).toMatchObject({ advanced: false })
    expect(h.release).toHaveBeenCalledTimes(1)
  })
  // Failure caught: every send unsuccessful released the slot once PER funnel; the release now runs once for the run.
  it('every send unsuccessful: the claim is given back once for the run, not once per funnel', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    await run()
    expect(h.release).toHaveBeenCalledTimes(1)
  })
  // Failure caught: one funnel's digest went out and the other was held; releasing the slot let the next run send the delivered funnel's digest a second time inside the cadence window.
  it('one funnel delivered and the other held (no recipients): the cursor stays, but the cadence claim is kept', async () => {
    h.audience.mockResolvedValueOnce(['a@x.ph']).mockResolvedValueOnce(null)
    const res = await run()
    expect(res).toMatchObject({ advanced: false })
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect(h.release).not.toHaveBeenCalled()
  })
  // Failure caught: releasing after a delivered digest would let the next run send a second digest inside the cadence window.
  it('every funnel delivered: the cursor advances and the cadence claim is kept', async () => {
    const res = await run()
    expect(res).toMatchObject({ advanced: true })
    expect(h.release).not.toHaveBeenCalled()
    expect(h.cursorWrites).toHaveLength(1)
  })
})
