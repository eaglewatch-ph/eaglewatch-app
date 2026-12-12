import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL route and emailed-notice helper; only the notifier and the import lookup are stubbed.
const h = vi.hoisted(() => ({ fire: false }))
vi.mock('@/lib/cron/auth', () => ({ assertCronAuth: () => null }))
vi.mock('@/lib/cron-health/registry', () => ({ mcdoImportReminder: { heartbeatKey: 'hb' } }))
vi.mock('@/lib/cron-health/outcome', () => ({ recordCronOutcome: vi.fn() }))
vi.mock('@/lib/datetime/pht', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/mcdo-stores/import/reminder', () => ({
  decideReminder: () => ({ fire: h.fire, neverImported: false, daysSinceImport: 40 }),
  buildReminderMessage: () => ({ title: 't', body: 'b' }),
  parseStaleDays: () => 30,
  parseRenudgeDays: () => 7,
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const CURSOR = 'mcdo.import_reminder.last_nudge_date'
const MARKER = `${CURSOR}.emailed_occurrence`
let settings = fakeAppSettings()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q: Record<string, unknown> = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true } }) }
      return q
    }
    if (t === 'mcdo_store_imports') {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit']) q[m] = () => q
      q.maybeSingle = async () => ({ data: { committed_at: '2026-08-01T00:00:00Z' } })
      return q
    }
    return settings.from(t)
  },
}
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => sb }))

import { GET } from '../route'

const run = async () => {
  const res = await GET(new Request('http://x'))
  if (res.status >= 400) throw new Error(((await res.json()) as { error?: string }).error ?? `cron failed ${res.status}`)
  return res
}

beforeEach(() => {
  vi.clearAllMocks()
  settings = fakeAppSettings()
  h.fire = false
})

defineInAppRetryContract({
  name: 'mcdo-import-reminder',
  cursorKey: CURSOR,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds: (ids) => { h.fire = ids.length > 0 },
  run,
  cursorFor: () => '2026-10-12',
  markerIdsFor: () => ['2026-08-01'],
})

describe('mcdo-import-reminder: a quiet run resets a leftover marker (it writes no cursor of its own)', () => {
  it('a non-fire run with a marker present resets it, so a later nudge for the same import state emails again', async () => {
    h.fire = true
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toBeDefined()
    expect(settings.get(MARKER)).toMatch(/"gen"/)
    h.fire = false
    await run()
    expect(settings.get(MARKER)).toBe('')
    h.fire = true
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    await run()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toBeUndefined()
  })
  it('a non-fire run with no marker writes nothing but the heartbeat', async () => {
    await run()
    expect(settings.upserts.filter((u) => u.some((r) => r.key === MARKER))).toHaveLength(0)
  })
  it('a failed marker reset fails the run like a failed cursor write', async () => {
    h.fire = true
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toBeDefined()
    h.fire = false
    settings.failUpsert = (rows) => rows.length === 1 && rows[0].key === MARKER && rows[0].value === ''
    await expect(run()).rejects.toBeDefined()
    expect(settings.get(MARKER)).toMatch(/"gen"/)
  })
})
