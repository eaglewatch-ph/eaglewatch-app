import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL route, real digest decision and real emailed-notice helper; only the notifier, the data
// loaders and the cadence gate are stubbed.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ dmcDriftSweep: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: vi.fn() }))
vi.mock('@/lib/dmc/drift-summary', async (orig) => ({ ...(await orig<typeof import('@/lib/dmc/drift-summary')>()), summarizeDriftForRow: vi.fn() }))
const h = vi.hoisted(() => ({ ids: [] as string[] }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async () => h.ids.map((id) => ({ id, period_code: '2026-09', drift_total_delta: '2', detachments: { name: 'Alpha' } })),
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))

const FP_KEY = 'dmc.drift_sweep.last_fingerprint'
let settings = fakeAppSettings()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels: ['in_app', 'email'] } }) }
      return q
    }
    if (t === 'dmc_documents') {
      // The sweep batch is empty: this test is about the alert leg, not the per-chart checks.
      const q: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data: [], error: null, count: 0 }) }
      for (const m of ['select', 'not', 'is', 'order', 'limit']) q[m] = () => q
      return q
    }
    return settings.from(t)
  },
}

import { GET } from '../route'

const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))
const setIds = (ids: string[]) => { h.ids = ids }

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings()
  h.ids = []
  gate.mockResolvedValue({ send: true })
})

defineInAppRetryContract({
  name: 'dmc-drift-sweep',
  cursorKey: FP_KEY,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds,
  run,
  cursorFor: (ids) => [...ids].sort().join(','),
  setStyle: true,
})

describe('dmc-drift-sweep: cadence slot while retrying in-app only', () => {
  it('the restricted retry claims NO cadence slot (nothing to email) and still advances the cursor', async () => {
    setIds(['G1'])
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toBeDefined()
    expect(gate).toHaveBeenCalledTimes(1)
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(gate).toHaveBeenCalledTimes(1)
    expect(releaseThrottle).not.toHaveBeenCalled()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
  })
  it('a held cadence gate on a first send keeps its in-app-only restriction', async () => {
    gate.mockResolvedValue({ send: false, reason: 'held' })
    setIds(['G1'])
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(notifyAdmins.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
  })
})
