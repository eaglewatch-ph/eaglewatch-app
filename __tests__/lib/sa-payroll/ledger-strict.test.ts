import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

// Incidents use the service-role client when one exists; route everything
// through the fake instead.
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedger, loadSaPayrollLedgerStrict, LedgerUnavailableError } from '@/lib/sa-payroll/ledger-loader'

const P = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const SOUNDOFFS = [
  { id: 's1', sa_id: 'sa-1', submitted_at: '2026-05-02T00:00:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' },
  { id: 's2', sa_id: 'sa-1', submitted_at: '2026-05-02T10:00:00+00:00', type: 'end', status: 'on_duty', shift: 'DS' },
]
const ok = (data: unknown) => ({ data, error: null })
const boom = { data: null, error: { message: 'timeout' } }

function world(over: Record<string, unknown> = {}) {
  return fakeSupabase({
    tables: {
      sa_inspections_sp: { select: ok([]) },
      sa_inspections_planet_sports_sp: { select: ok([]) },
      sa_inspections_det: { select: ok([]) },
      sa_inspections_planet_sports_det: { select: ok([]) },
      sa_other_activities: { select: ok([]) },
      sa_critical_incidents: { select: ok([]) },
      sa_soundoffs: { select: ok(SOUNDOFFS) },
      dtr_entries: { select: ok([]) },
      app_settings: { select: ok([]) },
      ...over,
    } as never,
  }).client as never
}

describe('loadSaPayrollLedgerStrict', () => {
  it('returns the summary plus a fingerprint and version', async () => {
    const r = await loadSaPayrollLedgerStrict(world(), P)
    expect(r.summary.totals.openDutyCount).toBe(0)
    expect(r.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(r.fingerprintVersion).toBe(1)
  })

  it.each([
    'sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_det',
    'sa_inspections_planet_sports_det', 'sa_other_activities', 'sa_critical_incidents',
    'sa_soundoffs', 'dtr_entries', 'app_settings',
  ])('throws LedgerUnavailableError when %s fails (nothing is treated as zero)', async (table) => {
    await expect(loadSaPayrollLedgerStrict(world({ [table]: { select: boom } }), P))
      .rejects.toBeInstanceOf(LedgerUnavailableError)
  })

  it('pages past 1000 rows instead of truncating', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: `x${String(i).padStart(4, '0')}`, sa_id: 'sa-1',
      submitted_at: '2026-05-03T00:00:00+00:00', type: 'start', status: 'day_off', shift: null,
    }))
    const page2 = [{ id: 'y1', sa_id: 'sa-1', submitted_at: '2026-05-04T00:00:00+00:00', type: 'start', status: 'day_off', shift: null }]
    const r = await loadSaPayrollLedgerStrict(world({ sa_soundoffs: { select: [ok(page1), ok(page2)] } }), P)
    expect(r.rows.soundoffs).toHaveLength(1001)
  })

  it('non-strict loader keeps today\'s semantics: a failed source degrades, it does not throw', async () => {
    const r = await loadSaPayrollLedger(world({ sa_soundoffs: { select: boom } }), P)
    expect(r.rows.soundoffs).toEqual([])
  })
})

// One test per SOURCE the strict loader reads: a pay-relevant change to a row
// from that source moves the fingerprint the loader returns; where meaningful,
// a pay-neutral change (re-filed under a new id, or next-period pad-zone work)
// does not. The 10h duty on 2026-05-02 (00:00Z-10:00Z) is the shared backdrop.
describe('loadSaPayrollLedgerStrict fingerprint, per source', () => {
  const fpOf = async (over: Record<string, unknown>) =>
    (await loadSaPayrollLedgerStrict(world(over), P)).fingerprint
  const MCDO = { name: 'McDo X', client_id: 'c1', clients: { name: "McDonald's" } }

  const sp = (over: Record<string, unknown> = {}) => ({
    id: 'a1', submitted_at: '2026-05-02T02:00:00+00:00', time_spent_mins: 60, store_id: 'st1', detachments: MCDO, ...over,
  })
  const det = (over: Record<string, unknown> = {}) => ({
    id: 'a1', visit_date: '2026-05-02', end_date: '2026-05-02', time_in: '10:00:00', time_out: '11:00:00', time_spent_mins: 60, detachment_id: 'dt1', detachments: MCDO, ...over,
  })

  const ACTIVITY_SOURCES: Array<{
    table: string
    row: Record<string, unknown>
    changed: Record<string, unknown>
    renamed: Record<string, unknown>
    padZone: Record<string, unknown>
    /** The mirror: work on the day BEFORE the period (the start edge of the ±1-day fetch). */
    padBefore: Record<string, unknown>
  }> = [
    { table: 'sa_inspections_sp', row: sp(), changed: sp({ time_spent_mins: 30 }), renamed: sp({ id: 'a2' }),
      padZone: sp({ id: 'p1', submitted_at: '2026-05-16T05:00:00+00:00' }),
      padBefore: sp({ id: 'b1', submitted_at: '2026-04-30T05:00:00+00:00' }) },
    { table: 'sa_inspections_planet_sports_sp', row: sp(), changed: sp({ time_spent_mins: 30 }), renamed: sp({ id: 'a2' }),
      padZone: sp({ id: 'p1', submitted_at: '2026-05-16T05:00:00+00:00' }),
      padBefore: sp({ id: 'b1', submitted_at: '2026-04-30T05:00:00+00:00' }) },
    { table: 'sa_inspections_det', row: det(), changed: det({ time_out: '12:30:00' }), renamed: det({ id: 'a2' }),
      padZone: det({ id: 'p1', visit_date: '2026-05-16', end_date: '2026-05-16' }),
      padBefore: det({ id: 'b1', visit_date: '2026-04-30', end_date: '2026-04-30' }) },
    { table: 'sa_inspections_planet_sports_det', row: det(), changed: det({ time_out: '12:30:00' }), renamed: det({ id: 'a2' }),
      padZone: det({ id: 'p1', visit_date: '2026-05-16', end_date: '2026-05-16' }),
      padBefore: det({ id: 'b1', visit_date: '2026-04-30', end_date: '2026-04-30' }) },
    {
      table: 'sa_other_activities',
      row: { id: 'o1', activity_date: '2026-05-02', end_date: null, time_in: '10:00:00', time_out: '11:00:00', category: 'x', detachment_id: null, detachments: null },
      changed: { id: 'o1', activity_date: '2026-05-02', end_date: null, time_in: '10:00:00', time_out: '12:00:00', category: 'x', detachment_id: null, detachments: null },
      renamed: { id: 'o2', activity_date: '2026-05-02', end_date: null, time_in: '10:00:00', time_out: '11:00:00', category: 'x', detachment_id: null, detachments: null },
      padZone: { id: 'p1', activity_date: '2026-05-16', end_date: null, time_in: '10:00:00', time_out: '11:00:00', category: 'x', detachment_id: null, detachments: null },
      padBefore: { id: 'b1', activity_date: '2026-04-30', end_date: null, time_in: '10:00:00', time_out: '11:00:00', category: 'x', detachment_id: null, detachments: null },
    },
    {
      table: 'sa_critical_incidents',
      row: { id: 'i1', incident_date: '2026-05-02T03:00:00+00:00', time_spent_mins: 30, detachment_id: 'dt1', detachments: MCDO },
      changed: { id: 'i1', incident_date: '2026-05-02T03:00:00+00:00', time_spent_mins: 45, detachment_id: 'dt1', detachments: MCDO },
      renamed: { id: 'i2', incident_date: '2026-05-02T03:00:00+00:00', time_spent_mins: 30, detachment_id: 'dt1', detachments: MCDO },
      padZone: { id: 'p1', incident_date: '2026-05-16T05:00:00+00:00', time_spent_mins: 30, detachment_id: 'dt1', detachments: MCDO },
      padBefore: { id: 'b1', incident_date: '2026-04-30T05:00:00+00:00', time_spent_mins: 30, detachment_id: 'dt1', detachments: MCDO },
    },
  ]

  describe.each(ACTIVITY_SOURCES)('$table', ({ table, row, changed, renamed, padZone, padBefore }) => {
    it('moves when an in-period row from this source changes, or one is added or removed', async () => {
      const base = await fpOf({ [table]: { select: ok([row]) } })
      expect(await fpOf({ [table]: { select: ok([changed]) } })).not.toBe(base)
      expect(await fpOf({ [table]: { select: ok([]) } })).not.toBe(base)
      expect(await fpOf({ [table]: { select: ok([row, { ...row, id: 'extra', ...(('time_in' in row) ? { time_in: '08:00:00', time_out: '09:00:00' } : {}) }]) } }))
        .not.toBe(base)
    })
    it('does not move when the same work is re-filed under a new id, or next-period work lands in the pad zone', async () => {
      const base = await fpOf({ [table]: { select: ok([row]) } })
      expect(await fpOf({ [table]: { select: ok([renamed]) } })).toBe(base)
      expect(await fpOf({ [table]: { select: ok([row, padZone]) } })).toBe(base)
    })
    it('does not move when previous-period work lands in the pad zone before the period start', async () => {
      const base = await fpOf({ [table]: { select: ok([row]) } })
      expect(await fpOf({ [table]: { select: ok([row, padBefore]) } })).toBe(base)
      // …and both pad edges at once.
      expect(await fpOf({ [table]: { select: ok([padBefore, row, padZone]) } })).toBe(base)
    })
  })

  it('sa_soundoffs: moves when an in-period duty changes; not when re-filed under new ids', async () => {
    const base = await fpOf({})
    const moved = SOUNDOFFS.map((r) => (r.id === 's2' ? { ...r, submitted_at: '2026-05-02T11:00:00+00:00' } : r))
    expect(await fpOf({ sa_soundoffs: { select: ok(moved) } })).not.toBe(base)
    expect(await fpOf({ sa_soundoffs: { select: ok([SOUNDOFFS[0]]) } })).not.toBe(base)
    const refiled = SOUNDOFFS.map((r) => ({ ...r, id: `${r.id}-refiled` }))
    expect(await fpOf({ sa_soundoffs: { select: ok(refiled) } })).toBe(base)
  })

  it('sa_soundoffs pad zone: an unpaired start just outside the period (either side) leaves it unchanged; the same row inside moves it', async () => {
    const base = await fpOf({})
    const soundoff = (id: string, submitted_at: string) => ({ id, sa_id: 'sa-1', submitted_at, type: 'start', status: 'on_duty', shift: 'DS' })
    const before = soundoff('pre', '2026-04-30T10:00:00+00:00')   // 18:00 PHT on Apr 30
    const after = soundoff('post', '2026-05-16T00:30:00+00:00')   // 08:30 PHT on May 16
    expect(await fpOf({ sa_soundoffs: { select: ok([...SOUNDOFFS, before]) } })).toBe(base)
    expect(await fpOf({ sa_soundoffs: { select: ok([...SOUNDOFFS, after]) } })).toBe(base)
    expect(await fpOf({ sa_soundoffs: { select: ok([...SOUNDOFFS, soundoff('in', '2026-05-14T00:30:00+00:00')]) } })).not.toBe(base)
  })

  it('dtr_entries: moves when a cover-up changes; not when re-filed under a new id', async () => {
    const cover = (over: Record<string, unknown> = {}) => ({
      id: 'd1', work_date: '2026-05-03', time_in: '2026-05-03T00:00:00+00:00', time_out: '2026-05-03T12:00:00+00:00',
      hours_worked: 12, shift: 'DS', status: 'present', detachments: { name: 'McDo X', clients: { name: "McDonald's" } }, ...over,
    })
    const base = await fpOf({ dtr_entries: { select: ok([cover()]) } })
    expect(await fpOf({ dtr_entries: { select: ok([cover({ hours_worked: 8 })]) } })).not.toBe(base)
    expect(await fpOf({ dtr_entries: { select: ok([]) } })).not.toBe(base)
    expect(await fpOf({ dtr_entries: { select: ok([cover({ id: 'd2' })]) } })).toBe(base)
  })

  it('dtr_entries pad zone: a cover-up just outside the period (either side) leaves it unchanged; one inside moves it', async () => {
    const cover = (id: string, work_date: string, time_in: string, time_out: string) => ({
      id, work_date, time_in, time_out, hours_worked: 12, shift: 'DS', status: 'present',
      detachments: { name: 'McDo X', clients: { name: "McDonald's" } },
    })
    const inPeriod = cover('d1', '2026-05-03', '2026-05-03T00:00:00+00:00', '2026-05-03T12:00:00+00:00')
    const base = await fpOf({ dtr_entries: { select: ok([inPeriod]) } })
    const before = cover('pre', '2026-04-30', '2026-04-30T00:00:00+00:00', '2026-04-30T12:00:00+00:00')
    const after = cover('post', '2026-05-16', '2026-05-16T00:00:00+00:00', '2026-05-16T12:00:00+00:00')
    expect(await fpOf({ dtr_entries: { select: ok([inPeriod, before]) } })).toBe(base)
    expect(await fpOf({ dtr_entries: { select: ok([inPeriod, after]) } })).toBe(base)
    const inside = cover('d9', '2026-05-10', '2026-05-10T00:00:00+00:00', '2026-05-10T12:00:00+00:00')
    expect(await fpOf({ dtr_entries: { select: ok([inPeriod, inside]) } })).not.toBe(base)
  })

  it('app_settings: moves when a pay setting changes (OT threshold); an unrelated key does not', async () => {
    const settings = (hours: string) => ({ select: ok([{ key: 'sa_payroll_regular_duty_hours', value: hours }]) })
    const base = await fpOf({ app_settings: settings('12') })
    expect(await fpOf({ app_settings: settings('8') })).not.toBe(base)
    expect(await fpOf({ app_settings: { select: ok([{ key: 'unrelated', value: 'x' }]) } })).toBe(base)
  })
})
