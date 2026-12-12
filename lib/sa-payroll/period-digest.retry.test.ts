import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL period digest and emailed-notice helper; only the notifier, the ledger loaders and the
// cadence gate are stubbed. The occurrence is the period: every setIds() call is a NEW ended period, a repeated run() is the same one.
const h = vi.hoisted(() => ({ n: 0, ended: false }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))
vi.mock('@/lib/sa-payroll/settings', () => ({ getSaPayrollLedgerSettings: async () => ({}) }))
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({
  loadSaPayrollLedgersForPeriodChecked: async () => ({ ledgers: new Map([['sa1', {}]]), incompleteSaIds: [], settingsFallback: false }),
}))
vi.mock('@/lib/sa-payroll/stats', () => ({
  ledgerToKpis: () => ({ workedMins: 480, otMins: 0, idlePct: 0, dayOffCount: 0, coverupCount: 0, openDutyCount: 0 }),
}))
vi.mock('@/lib/sa-payroll/roster', () => ({
  readSaRoster: async () => ({ ok: true, roster: [{ id: 'sa1', full_name: 'Ana Reyes', user_id: null, permanentOut: false }] }),
}))
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ loadPendingRequests: async () => ({ ok: true, items: [] }) }))
const period = () => ({ id: `p${h.n}`, period_code: `2026-10-${h.n}`, start_date: `2026-10-${10 + h.n - 1}`, end_date: `2026-10-${10 + h.n}` })
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/periods')>()),
  readSaPeriods: async () => ({ ok: true, periods: h.ended ? [period()] : [] }),
}))
vi.mock('@/lib/datetime/pht', async (orig) => ({
  ...(await orig<typeof import('@/lib/datetime/pht')>()),
  todayPHT: () => `2026-10-${10 + h.n + 1}`,
}))

import { runSaPayrollPeriodDigest, DIGEST_CURSOR_KEY } from './period-digest'

let settings = fakeAppSettings()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true }, error: null, status: 200 }) }
      return q
    }
    return settings.from(t)
  },
} as never

const run = () => runSaPayrollPeriodDigest(sb)
const setIds = (ids: string[]) => {
  h.n += 1
  h.ended = ids.length > 0
}

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings()
  h.n = 0
  h.ended = false
  gate.mockResolvedValue({ send: true })
})

defineInAppRetryContract({
  name: 'sa-payroll period digest',
  cursorKey: DIGEST_CURSOR_KEY,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds,
  run,
  cursorFor: () => period().end_date,
  markerIdsFor: () => [period().period_code],
})

describe('sa-payroll period digest: cadence slot while retrying in-app only', () => {
  it('the restricted retry claims NO cadence slot (nothing to email) and advances the cursor to the period end', async () => {
    setIds(['G1'])
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('sa_payroll_period_digest: in-app notification was not written')
    expect(gate).toHaveBeenCalledTimes(1)
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(gate).toHaveBeenCalledTimes(1)
    expect(releaseThrottle).not.toHaveBeenCalled()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
    expect(settings.get(DIGEST_CURSOR_KEY)).toBe(period().end_date)
  })
  it('a read failure of the cursor still throws before anything is sent (strict read kept)', async () => {
    setIds(['G1'])
    settings.failRead = true
    await expect(run()).rejects.toThrow('digest cursor read failed')
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
})
