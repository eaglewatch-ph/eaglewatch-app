import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineInAppRetryContract } from '@/lib/notifications/__tests__/retry-contract'
import { fakeAppSettings } from '@/lib/notifications/__tests__/fake-app-settings'

// #2235: stateful multi-pass runs of the REAL weekly route and its real decision (fires on ANY set change); only the notifier is mocked.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ idofPaperTrailNudge: {} }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-12' }))
const h = vi.hoisted(() => ({ entryIds: [] as string[], rows: null as Record<string, unknown>[] | null }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const FP_KEY = 'idof.paper_trail_nudge.last_fingerprint'
let settings = fakeAppSettings()
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels: ['in_app', 'email'] } }) }
      return q
    }
    if (t === 'idof_entries') {
      // Rows are given oldest first. Like PostgREST, limit/range cut the result and one response never exceeds 1,000 rows.
      let from = 0
      let size = 1000
      const q: Record<string, unknown> = {
        then: (res: (v: unknown) => unknown) => res({
          data: (h.rows ?? h.entryIds.map((id) => ({ id, reported_by: null, reported_by_employee_id: null, received_by: null, accounting_confirmed_at: null, detachment: { name: 'Alpha' } }))).slice(from, from + size),
          error: null,
        }),
      }
      for (const m of ['select', 'is', 'gte', 'lte', 'order']) q[m] = () => q
      q.limit = (n: number) => { size = Math.min(n, size); return q }
      q.range = (a: number, b: number) => { from = a; size = Math.min(b - a + 1, 1000); return q }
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
  h.entryIds = []
  h.rows = null
})

defineInAppRetryContract({
  name: 'idof-paper-trail-nudge',
  cursorKey: FP_KEY,
  getSettings: () => settings,
  notify: notifyAdmins,
  setIds: (ids) => { h.entryIds = ids },
  run,
  cursorFor: (ids) => [...ids].sort().join(','),
  setStyle: true,
})

describe('idof-paper-trail-nudge: the weekly set changes between attempts', () => {
  it('an entry fixed in between (set shrank) still retries in-app only; a newly overdue entry sends in full', async () => {
    h.entryIds = ['E1', 'E2']
    notifyAdmins.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('idof_paper_trail_nudge: in-app notification was not written')
    h.entryIds = ['E1']
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(notifyAdmins.mock.calls[1][0].restrictChannels).toEqual(['in_app'])
    // next week: cursor is now 'E1'; a new entry makes a NEW occurrence
    h.entryIds = ['E1', 'E3']
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-2', emailSent: true })
    await run()
    expect(notifyAdmins.mock.calls[2][0].restrictChannels).toBeUndefined()
  })
})

describe('idof-paper-trail-nudge: a line split into parts (#809)', () => {
  const part = (id: string, start_date: string, end_date: string | null, done: Record<string, string> = {}) => ({
    id, start_date, end_date, detachment_id: 'd1', created_at: '2026-10-01T00:00:00+00:00', request_type: 'increase',
    post_assignment: 'General', idof_number: null, import_row_ref: null, augmentation_report_id: null,
    reported_by: null, reported_by_employee_id: null, received_by: null, accounting_confirmed_at: null,
    detachment: { name: 'Alpha' }, ...done,
  })

  // Catches: one split line chased twice, and the digest re-sent because a split or a completed part changed the fingerprint.
  it('is one entry under its first id, before the split, after it and with one part completed', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    h.rows = [part('E1', '2026-10-01', null)]
    await run()
    h.rows = [part('E2', '2026-10-05', null), part('E1', '2026-10-01', '2026-10-04')]
    expect(await run()).toEqual({ fired: false, count: 1 })
    h.rows = [part('E2', '2026-10-05', null), part('E1', '2026-10-01', '2026-10-04', { reported_by: 'x', received_by: 'x', accounting_confirmed_at: 'x' })]
    expect(await run()).toEqual({ fired: false, count: 1 })
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
  })

  // Catches: a gap in only one part being lost, or the fields listed out of order.
  it('lists what any part is missing, in the usual field order', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    h.rows = [
      part('E1', '2026-10-01', '2026-10-04', { reported_by: 'x', received_by: 'x' }),
      part('E2', '2026-10-05', null, { reported_by: 'x', accounting_confirmed_at: 'x' }),
    ]
    await run()
    expect(notifyAdmins.mock.calls[0][0].body).toContain('Alpha (received by, accounting acknowledged).')
  })

  // Catches: the read stopping at the oldest 200 rows (or one 1,000-row response), so a newer line with missing paperwork
  // behind a pile of completed ones is never read and nobody is reminded (#822).
  it('still reports a newer incomplete line behind more than a page of completed older ones', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    const done = { reported_by: 'x', received_by: 'x', accounting_confirmed_at: 'x' }
    h.rows = [...Array.from({ length: 1000 }, (_, i) => part(`D${i}`, '2026-09-01', null, done)), part('E1', '2026-10-01', null)]
    expect(await run()).toEqual({ fired: true, count: 1 })
  })
})
