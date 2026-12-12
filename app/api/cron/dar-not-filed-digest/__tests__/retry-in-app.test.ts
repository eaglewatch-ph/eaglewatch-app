import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL route and digest builder; only the notifier, the RPC and the cadence gate are stubbed.
// The notice's occurrence is its work date: every setIds() call moves to the next work date (a new day), a repeated run() does not.
const h = vi.hoisted(() => ({ day: 13, missed: false, rpc: vi.fn() }))
const FP = 'dar.not_filed_digest.last_work_date'
let settings = fakeAppSettings()
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      rpc: h.rpc,
      from: (table: string) => {
        if (table === 'notification_registry') {
          const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true }, error: null }) }
          return q
        }
        return settings.from(table)
      },
    }, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ darNotFiledDigest: {} }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))
// "today" is workDate + 1
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => `2026-10-${String(h.day + 1).padStart(2, '0')}` }))

import { GET } from '../route'

const workDate = () => `2026-10-${String(h.day).padStart(2, '0')}`
const run = () => GET(new Request('http://x/api/cron/dar-not-filed-digest')) as unknown as Promise<Record<string, unknown>>
const setIds = (ids: string[]) => {
  h.day += 1
  h.missed = ids.length > 0
}

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings({ [FP]: '2026-10-13' })
  h.day = 13
  h.missed = false
  gate.mockResolvedValue({ send: true })
  h.rpc.mockImplementation(async () => ({
    data: h.missed
      ? [{ detachment_id: 'id-a', detachment_name: 'Inoza Tower', category: 'missed', deadline_at: '2026-10-13T02:00:00Z', last_filed_date: '2026-10-01', days_without: 11, never_filed: false }]
      : [{ detachment_id: 'id-b', detachment_name: 'Ok', category: 'filed', deadline_at: '2026-10-13T02:00:00Z', last_filed_date: workDate(), days_without: 0, never_filed: false }],
    error: null,
  }))
})

defineInAppRetryContract({
  name: 'dar-not-filed-digest',
  cursorKey: FP,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds,
  run,
  cursorFor: () => workDate(),
  markerIdsFor: () => [workDate()],
  forwardOnlyCursor: true,
})

describe('dar-not-filed-digest: cadence slot while retrying in-app only', () => {
  it('the restricted same-day retry claims NO cadence slot and still advances the cursor to the work date', async () => {
    setIds(['G1'])
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toBeDefined()
    expect(gate).toHaveBeenCalledTimes(1)
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(gate).toHaveBeenCalledTimes(1)
    expect(releaseThrottle).not.toHaveBeenCalled()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
    expect(settings.get(FP)).toBe(workDate())
  })
})
