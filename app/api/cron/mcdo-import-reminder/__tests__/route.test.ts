import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/cron/auth', () => ({ assertCronAuth: () => null }))
vi.mock('@/lib/cron-health/registry', () => ({ mcdoImportReminder: { heartbeatKey: 'hb' } }))
const recordCronOutcome = vi.fn()
vi.mock('@/lib/cron-health/outcome', () => ({ recordCronOutcome: (...a: unknown[]) => recordCronOutcome(...a) }))
vi.mock('@/lib/datetime/pht', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/mcdo-stores/import/reminder', () => ({
  decideReminder: () => ({ fire: true, neverImported: false, daysSinceImport: 40 }),
  buildReminderMessage: () => ({ title: 't', body: 'b' }),
  parseStaleDays: () => 30,
  parseRenudgeDays: () => 7,
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const upsert = vi.fn()
const sb = {
  from: (t: string) => {
    const q: Record<string, unknown> = { upsert }
    if (t === 'notification_registry') {
      Object.assign(q, { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true } }) })
    } else if (t === 'mcdo_store_imports') {
      for (const m of ['select', 'eq', 'order', 'limit']) q[m] = () => q
      q.maybeSingle = async () => ({ data: { committed_at: '2026-08-01T00:00:00Z' } })
    } else {
      // app_settings: the settings read is awaited after .in(); the heartbeat/cursor writes go through upsert.
      q.select = () => q
      q.in = async () => ({ data: [] })
    }
    return q
  },
}
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => sb }))

import { GET } from '../route'

const run = () => GET(new Request('http://x'))
// #2235: the cursor and the emailed-marker reset travel in ONE array upsert.
const cursorWrites = () => upsert.mock.calls.filter((c) => Array.isArray(c[0]) && (c[0] as { key: string }[])[0].key === 'mcdo.import_reminder.last_nudge_date')

beforeEach(() => {
  vi.clearAllMocks()
  upsert.mockResolvedValue({ error: null })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
})

describe('mcdo-import-reminder cron: delivery before the cursor (#2208)', () => {
  it('in-app row not written: fails the run (500) and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    const res = await run()
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ ok: false, error: 'mcdo_import_reminder: in-app notification was not written' })
    expect(cursorWrites()).toHaveLength(0)
    expect(recordCronOutcome.mock.calls[0][2]).toMatchObject({ status: 'failed' })
  })
  it('in-app not expected (kind or channel off): the cursor still advances', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    expect((await run()).status).toBe(200)
    expect(cursorWrites()).toHaveLength(1)
  })
  // #3196: an email-only kind has no inbox row, so an email that every send failed (and the retry queue could not hold) was counted as delivered and never retried.
  it('email-only kind whose email failed with nobody holding it: fails the run (500) and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
    const res = await run()
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ ok: false, error: 'mcdo_import_reminder: email notification was not delivered' })
    expect(cursorWrites()).toHaveLength(0)
  })
  it('cursor upsert error: fails the run with the code only', async () => {
    upsert.mockImplementation(async (rows: { key: string } | { key: string }[]) =>
      Array.isArray(rows) ? { error: { code: '23505', message: 'secret detail' } } : { error: null })
    const res = await run()
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ error: 'app_settings cursor upsert failed (code 23505)' })
  })
  it('happy path writes the cursor with today and passes a provider key base stable per PHT day', async () => {
    expect((await run()).status).toBe(200)
    expect(cursorWrites()[0][0]).toEqual([
      { key: 'mcdo.import_reminder.last_nudge_date', value: '2026-10-12' },
      { key: 'mcdo.import_reminder.last_nudge_date.emailed_occurrence', value: '' },
    ])
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('mcdo_import.reminder_due:2026-10-12')
  })
})
