import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL route, real digest decision, real emailed-notice helper; only the notifier is mocked.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ onDutyGuardCodeDigest: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
const h = vi.hoisted(() => ({ guards: [] as { id: string; full_name: string }[] }))
vi.mock('@/lib/dashboard/onduty-missing-guard-code', () => ({ getOnDutyGuardsMissingGuardCode: async () => h.guards }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const FP_KEY = 'deployment.onduty_guard_code_digest.last_fingerprint'
let settings = fakeAppSettings()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels: ['in_app', 'email'] } }) }
      return q
    }
    return settings.from(t)
  },
}

import { GET } from '../route'

const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings()
  h.guards = []
})

defineInAppRetryContract({
  name: 'onduty-guard-code-digest',
  cursorKey: FP_KEY,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds: (ids) => { h.guards = ids.map((id) => ({ id, full_name: `Guard ${id}` })) },
  run,
  cursorFor: (ids) => [...ids].sort().join(','),
  setStyle: true,
})

describe('onduty-guard-code-digest: unrelated churn between attempts', () => {
  it('a guard leaving while another stays keeps the retry in-app only', async () => {
    h.guards = [{ id: 'G1', full_name: 'a' }, { id: 'G2', full_name: 'b' }]
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('in-app notification was not written')
    h.guards = [{ id: 'G2', full_name: 'b' }]
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
  })
})
