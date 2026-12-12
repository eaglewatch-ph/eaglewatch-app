import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'
import { formatUnfinishedNudgeCursor } from '@/lib/doc201/unfinished-reminder'
import { emailedMarkerKey } from '@/lib/notifications/emailed-notice'

// #2235: stateful multi-pass runs of the REAL hourly route and decision; only the notifier and the import read are stubbed.
const h = vi.hoisted(() => ({ ids: [] as string[] }))
const NOW = Date.parse('2026-10-30T06:00:00Z')
let settings = fakeAppSettings()
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      from: (table: string) => {
        if (table === 'notification_registry') {
          const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true }, error: null }) }
          return q
        }
        return settings.from(table)
      },
    }, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ doc201UnfinishedImport: {} }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('@/app/dashboard/admin/deployment/expiring-files/import/unfinished', () => ({
  readAllUnfinishedDoc201Imports: async () => h.ids.map((importId) => ({ importId, state: 'stopped', unfinishedSince: new Date(NOW - 120 * 60_000).toISOString(), sourceFilename: 'list.xlsx' })),
}))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-30' }))

import { GET } from '../route'

const CURSOR_KEY = 'doc201.unfinished_import.notified'
const MARKER = emailedMarkerKey(CURSOR_KEY)
const run = () => GET(new Request('http://x/api/cron/doc201-unfinished-import')) as unknown as Promise<Record<string, unknown>>

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  settings = fakeAppSettings()
  h.ids = []
})

defineInAppRetryContract({
  name: 'doc201-unfinished-import',
  cursorKey: CURSOR_KEY,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds: (ids) => { h.ids = ids },
  run,
  cursorFor: (ids) => formatUnfinishedNudgeCursor(Object.fromEntries(ids.map((i) => [i, '2026-10-30']))),
  setStyle: true,
})

describe('doc201-unfinished-import: nothing due', () => {
  it('writes no marker and no cursor when nothing is unfinished', async () => {
    await run()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(settings.upserts).toHaveLength(0)
  })
})

describe('doc201-unfinished-import: a quiet run resets a leftover marker (R1-F2)', () => {
  it('nothing due and no cursor change with a marker present resets it, so a later nudge for the same import emails again', async () => {
    h.ids = ['imp-a']
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toBeDefined()
    expect(settings.get(MARKER)).toMatch(/"gen"/)
    h.ids = [] // the import was resumed or finished
    await run()
    expect(settings.get(MARKER)).toBe('')
    h.ids = ['imp-a'] // left unfinished again while the cursor JSON is unchanged
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    await run()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toBeUndefined()
  })
  it('a quiet run with no marker writes no marker', async () => {
    await run()
    expect(settings.upserts.filter((u) => u.some((r) => r.key === MARKER))).toHaveLength(0)
  })
  it('a failed marker reset fails the run like a failed cursor write', async () => {
    h.ids = ['imp-a']
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toBeDefined()
    h.ids = []
    settings.failUpsert = (rows) => rows.length === 1 && rows[0].key === MARKER && rows[0].value === ''
    await expect(run()).rejects.toBeDefined()
    expect(settings.get(MARKER)).toMatch(/"gen"/)
  })
})
