import { describe, it, expect, vi, beforeEach } from 'vitest'

// withCronHealth only adds auth / heartbeat / outcome recording around the handler; run the handler directly.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ ciOpsDigest: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/ci-stats/targets', () => ({ loadCiTargets: async () => ({}) }))
// No per-owner digests in this run: only the admin digest leg is under test.
vi.mock('@/lib/critical-incidents/ops-digest', () => ({
  buildOpsDigest: () => ({ title: 't', body: 'b' }),
  buildOwnerDigests: () => [],
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
// The REAL release rule (releaseCadenceWhenNoEmail) runs over a spied throttle release; only the gate is stubbed.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ channels: [] }) }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))

const tiles = { open: 3, past_target: 1, awaiting_email: 0, cctv_outstanding: 0 }
const sb = {
  rpc: async () => ({ data: { tiles }, error: null }),
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true } }) }
      return q
    }
    // profiles / user_notification_preferences eligibility reads: empty (there are no owners).
    const q: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data: [], error: null }) }
    for (const m of ['select', 'eq', 'in']) q[m] = () => q
    return q
  },
}

import { GET } from '../route'

const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))
const SLOT = 'cadence:admin:critical_incident.ops_digest'

beforeEach(() => {
  vi.clearAllMocks()
  gate.mockResolvedValue({ send: true })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
})

describe('ci-ops-digest cron: the email cadence slot (#1996) and provider key (#1995)', () => {
  it('an email went out: the granted slot is kept', async () => {
    await run()
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('notifyAdmins emailed nobody: the granted slot is given back and the run still succeeds', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(await run()).toMatchObject({ open: 3 })
    expect(releaseThrottle).toHaveBeenCalledWith(SLOT)
  })
  it('notifyAdmins throws: the slot is KEPT (an email may already have left)', async () => {
    notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(run()).rejects.toThrow('boom')
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('a held gate took no claim: nothing is released', async () => {
    gate.mockResolvedValue({ send: false, reason: 'held' })
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('passes a provider key base stable per PHT day', async () => {
    await run()
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('critical_incident.ops_digest:2026-10-12')
  })
})
