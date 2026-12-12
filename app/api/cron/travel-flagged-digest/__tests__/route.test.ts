import { describe, it, expect, vi, beforeEach } from 'vitest'

// withCronHealth only adds auth / heartbeat / outcome recording around the handler; run the handler directly.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ travelFlaggedDigest: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/accessibility/travel-loader', () => ({
  loadTravelRows: async () => ({ rows: [{ id: 'g1', status: 'flagged' }], stats: { routablePreciseCount: 0, addressFixCounts: {} } }),
}))
vi.mock('@/lib/accessibility/travel-digest', () => ({
  decideTravelDigest: () => ({ fire: true, fingerprint: 'g1', added: ['g1'], cleared: 0 }),
  buildTravelDigestMessage: () => ({ title: 't', body: 'b' }),
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
// The REAL release rule (releaseCadenceWhenNoEmail) runs over a spied throttle release; only the gate is stubbed.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))

const upsert = vi.fn()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels: ['email'] } }) }
      return q
    }
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: 'g0' } }), upsert }
    return q
  },
}

import { GET } from '../route'

// Only the emailed-occurrence marker may be written on a failed run (#2235); the cursor+marker reset travels in ONE array upsert.
const cursorWrites = () => upsert.mock.calls.filter((c) => Array.isArray(c[0]))
const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))
const SLOT = 'cadence:admin:travel.flagged_digest'

beforeEach(() => {
  vi.clearAllMocks()
  gate.mockResolvedValue({ send: true })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  upsert.mockResolvedValue({ error: null })
})

describe('travel-flagged-digest cron: the email cadence slot (#1996) and provider key (#1995)', () => {
  it('an email went out: the granted slot is kept', async () => {
    await run()
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('notifyAdmins emailed nobody: the granted slot is given back and the run still succeeds', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(await run()).toMatchObject({ fired: true })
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
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('travel.flagged_digest:2026-10-12')
  })
})

describe('travel-flagged-digest cron: delivery before the cursor (#2208)', () => {
  it('in-app row not written: throws and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('travel_flagged_digest: in-app notification was not written')
    expect(cursorWrites()).toHaveLength(0)
  })
  it('in-app not expected (kind or channel off): the cursor still advances', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    await run()
    expect(cursorWrites()).toHaveLength(1)
  })
  it('cursor upsert error: throws with the code only', async () => {
    upsert.mockResolvedValue({ error: { code: '23505', message: 'secret detail' } })
    const err = await run().catch((e) => e as Error)
    expect((err as Error).message).toBe('app_settings cursor upsert failed (code 23505)')
  })
  it('happy path writes the cursor with the new fingerprint', async () => {
    await run()
    expect(cursorWrites()[0][0][0].value).toBe('g1')
  })
})
