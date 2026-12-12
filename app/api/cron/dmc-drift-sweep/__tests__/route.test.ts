import { describe, it, expect, vi, beforeEach } from 'vitest'

// withCronHealth only adds auth / heartbeat / outcome recording around the handler; run the handler directly.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ dmcDriftSweep: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: vi.fn() }))
vi.mock('@/lib/dmc/drift-summary', () => ({
  summarizeDriftForRow: vi.fn(),
  decideDriftDigest: () => ({ fire: true, fingerprint: 'fp1', newIds: ['m1'] }),
  buildDriftAlertMessage: () => ({ title: 't', body: 'b' }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async () => [{ id: 'm1', period_code: '2026-09', drift_total_delta: '2', detachments: { name: 'Alpha' } }],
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
    if (t === 'dmc_documents') {
      // The sweep batch is empty: this test is about the alert leg, not the per-chart checks.
      const q: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data: [], error: null, count: 0 }) }
      for (const m of ['select', 'not', 'is', 'order', 'limit']) q[m] = () => q
      return q
    }
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: 'fp0' } }), upsert }
    return q
  },
}

import { GET } from '../route'

const cursorWrites = () => upsert.mock.calls.filter((c) => Array.isArray(c[0]))
const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))
const SLOT = 'cadence:admin:manhour.dmc_snapshot_drift'

beforeEach(() => {
  vi.clearAllMocks()
  gate.mockResolvedValue({ send: true })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  upsert.mockResolvedValue({ error: null })
})

describe('dmc-drift-sweep cron: the email cadence slot (#1996) and provider key (#1995)', () => {
  it('an email went out: the granted slot is kept', async () => {
    await run()
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('notifyAdmins emailed nobody: the granted slot is given back and the run still succeeds', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(await run()).toMatchObject({ alerted: 1 })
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
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('manhour.dmc_snapshot_drift:2026-10-12')
  })
})

describe('dmc-drift-sweep cron: delivery before the cursor (#2208)', () => {
  it('in-app row not written: throws and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('dmc_drift_sweep: in-app notification was not written')
    // Only the emailed-occurrence marker is written (#2235); the cursor row is never touched.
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
    // the cursor and the emailed marker reset travel in ONE upsert
    expect(cursorWrites()[0][0]).toEqual([
      { key: 'dmc.drift_sweep.last_fingerprint', value: 'fp1' },
      { key: 'dmc.drift_sweep.last_fingerprint.emailed_occurrence', value: '' },
    ])
  })
})
