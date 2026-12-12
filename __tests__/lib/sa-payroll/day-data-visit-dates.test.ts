// The day page / day fingerprint must attribute DATED SP inspections (visit_date set, #1638) exactly like the ledger:
// the typed PHT span, start-date attribution, fetched by visit_date too (a visit typed into the period but submitted
// after it is not missed). Legacy (undated) rows keep submit-time rules. Runs the REAL ledger loader and the REAL day
// loader over the same in-memory PostgREST stand-in, so the parity assertion compares actual outputs.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { loadDayVisits, buildDayVisits, type DayRows } from '@/lib/sa-payroll/day-data'
import { phtDateOf } from '@/lib/sa-payroll/duty-ledger'

const P1 = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const DET = { name: 'MCDO ALPHA', client_id: 'c1', clients: { name: "McDonald's PH" } }
const empty: DayRows = { sp: [], spPs: [], det: [], detPs: [], other: [], incidents: [], soundoffs: [] }

const legacy = (id: string, submitted_at: string, mins: number) =>
  ({ id, sa_id: 'sa-1', submitted_at, time_spent_mins: mins, store_id: 'd1', visit_date: null, end_date: null, start_time: null, end_time: null, detachments: DET })
const dated = (id: string, o: { visit_date: string; end_date: string; start_time: string; end_time: string; submitted_at: string }) =>
  ({ id, sa_id: 'sa-1', store_id: 'd1', time_spent_mins: 999, detachments: DET, ...o })

// 23:30 on the 4th to 00:30 on the 5th, submitted at 01:00 PHT on the 5th: the legacy rule would put it on the 5th.
const OVERNIGHT = dated('overnight', { visit_date: '2026-05-04', end_date: '2026-05-05', start_time: '23:30', end_time: '00:30', submitted_at: '2026-05-04T17:00:00Z' })
// Typed into the period, submitted three weeks after it closed.
const VERY_LATE = dated('very-late', { visit_date: '2026-05-14', end_date: '2026-05-14', start_time: '14:00', end_time: '14:45', submitted_at: '2026-06-05T02:00:00Z' })
const LEGACY = legacy('old', '2026-05-03T02:00:00Z', 30)

function world(sp: unknown[]) {
  return memorySupabase({
    sa_inspections_sp: sp as never[],
    sa_inspections_planet_sports_sp: [], sa_inspections_det: [], sa_inspections_planet_sports_det: [],
    sa_other_activities: [], sa_critical_incidents: [], sa_soundoffs: [], dtr_entries: [], app_settings: [],
  }).client
}

describe('buildDayVisits: dated SP rows use the typed span', () => {
  it('an overnight dated visit lands on its START date with the typed arrival/departure', () => {
    const byDay = buildDayVisits({ ...empty, sp: [OVERNIGHT] }, '2026-05-01', '2026-05-15')
    expect(byDay.get('2026-05-05')).toBeUndefined()
    expect(byDay.get('2026-05-04')![0]).toMatchObject({
      id: 'overnight', workDate: '2026-05-04', arrivedAt: '2026-05-04T15:30:00.000Z', departedAt: '2026-05-04T16:30:00.000Z', spentMins: 60, typedSpan: true,
    })
  })
  it('a legacy row is unchanged: submitted minus time spent', () => {
    const v = buildDayVisits({ ...empty, sp: [LEGACY] }, '2026-05-01', '2026-05-15').get('2026-05-03')![0]
    expect(v).toMatchObject({ arrivedAt: '2026-05-03T01:30:00.000Z', departedAt: '2026-05-03T02:00:00Z', spentMins: 30 })
    // The flag is OMITTED (not false) on legacy rows, so a legacy row hashes exactly as it did before dated visits existed.
    expect("typedSpan" in v).toBe(false)
  })
  it('a dated row with an invalid span is skipped, like the ledger (never shown at submit time)', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const bad = dated('bad', { visit_date: '2026-05-04', end_date: '2026-05-04', start_time: '10:00', end_time: '09:00', submitted_at: '2026-05-04T05:00:00Z' })
      expect(buildDayVisits({ ...empty, sp: [bad] }, '2026-05-01', '2026-05-15').size).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('loadDayVisits: fetch window reads dated rows by visit_date', () => {
  it('includes a dated visit submitted after the period, on its visit date; a late legacy row stays out', async () => {
    const r = await loadDayVisits(world([VERY_LATE, legacy('old-late', '2026-06-05T02:00:00Z', 30)]) as never, P1)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect([...r.byDay.keys()]).toEqual(['2026-05-14'])
    expect(r.byDay.get('2026-05-14')![0]).toMatchObject({ id: 'very-late', arrivedAt: '2026-05-14T06:00:00.000Z', spentMins: 45 })
  })

  it('parity: per-day attribution of SP visits equals the ledger on one mixed fixture', async () => {
    const sp = [
      OVERNIGHT, VERY_LATE, LEGACY, legacy('old-late', '2026-06-05T02:00:00Z', 30),
      dated('dated-outside', { visit_date: '2026-04-02', end_date: '2026-04-02', start_time: '09:00', end_time: '10:00', submitted_at: '2026-05-08T02:00:00Z' }),
      dated('late-in', { visit_date: '2026-05-06', end_date: '2026-05-06', start_time: '10:00', end_time: '11:00', submitted_at: '2026-05-10T09:00:00Z' }),
    ]
    const ledger = await loadSaPayrollLedgerStrict(world(sp), P1)
    const ledgerDays = ledger.summary.activities
      .filter((a) => a.kind === 'inspection_sp')
      .map((a) => `${phtDateOf(a.startAt)}|${a.startAt}`)
      .filter((k) => k.slice(0, 10) >= P1.periodStart && k.slice(0, 10) <= P1.periodEnd)
      .sort()
    const day = await loadDayVisits(world(sp) as never, P1)
    expect(day.ok).toBe(true)
    if (!day.ok) return
    const dayDays = [...day.byDay.values()].flat().filter((v) => v.source === 'sp_mcdo').map((v) => `${v.workDate}|${v.arrivedAt}`).sort()
    expect(dayDays).toEqual(ledgerDays)
    expect(dayDays.length).toBe(4)
  })
})
