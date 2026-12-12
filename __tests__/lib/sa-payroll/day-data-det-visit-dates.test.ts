// The day page / day fingerprint must attribute DATED Detachment inspections exactly like the ledger: the typed PHT span
// (visit_date time_in -> end_date time_out), credited to the START date, fetched by visit_date (a visit typed into the
// period but filed after it is not missed), undated rows never shown. Runs the REAL day loader and the REAL ledger loader
// over the same in-memory PostgREST stand-in so the parity assertion compares actual outputs.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { loadDayVisits, buildDayVisits, fetchDayRows, clipDayRowsToPeriod, type DayRows } from '@/lib/sa-payroll/day-data'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'
import { fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { phtDateOf } from '@/lib/sa-payroll/duty-ledger'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'

const P1 = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const DET = { name: 'MCDO ALPHA', client_id: 'c1', clients: { name: "McDonald's PH" } }
const empty: DayRows = { sp: [], spPs: [], det: [], detPs: [], other: [], incidents: [], soundoffs: [] }
const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary

type O = { visit_date: string | null; end_date: string | null; time_in: string; time_out: string; submitted_at: string }
const det = (id: string, o: O) => ({ id, sa_id: 'sa-1', detachment_id: 'd1', time_spent_mins: 999, travel_time_mins: 5, detachments: DET, remarks: `r ${id}`, ...o })

// 23:30 on the 4th to 00:30 on the 5th, filed at 01:00 PHT on the 5th.
const OVERNIGHT = det('overnight', { visit_date: '2026-05-04', end_date: '2026-05-05', time_in: '23:30:00', time_out: '00:30:00', submitted_at: '2026-05-04T17:00:00Z' })
const VERY_LATE = det('very-late', { visit_date: '2026-05-14', end_date: '2026-05-14', time_in: '14:00:00', time_out: '14:45:00', submitted_at: '2026-06-05T02:00:00Z' })
const UNDATED = det('undated', { visit_date: null, end_date: null, time_in: '09:00:00', time_out: '10:00:00', submitted_at: '2026-05-03T02:00:00Z' })

function world(detRows: unknown[]) {
  return memorySupabase({
    sa_inspections_sp: [], sa_inspections_planet_sports_sp: [], sa_inspections_det: detRows as never[], sa_inspections_planet_sports_det: [],
    sa_other_activities: [], sa_critical_incidents: [], sa_soundoffs: [], dtr_entries: [], app_settings: [],
  }).client
}

describe('det visits on the day page', () => {
  it('a dated det visit is the typed span and belongs to the START day (overnight: the 4th, not the 5th)', () => {
    const v = buildDayVisits({ ...empty, det: [OVERNIGHT] }, '2026-05-01', '2026-05-15')
    expect(v.get('2026-05-04')![0]).toMatchObject({ id: 'overnight', source: 'det_mcdo', typedSpan: true, spentMins: 60, arrivedAt: '2026-05-04T15:30:00.000Z', departedAt: '2026-05-04T16:30:00.000Z' })
    expect(v.has('2026-05-05')).toBe(false)
  })
  it('an undated row and a row with an invalid span are not shown', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = det('bad', { visit_date: '2026-05-04', end_date: '2026-05-04', time_in: '11:00:00', time_out: '10:00:00', submitted_at: '2026-05-04T02:00:00Z' })
    const v = buildDayVisits({ ...empty, det: [UNDATED], detPs: [bad] }, '2026-05-01', '2026-05-15')
    expect([...v.keys()]).toEqual([])
    err.mockRestore()
  })
  it('fetchDayRows reads by visit_date: a visit filed three weeks after the period is fetched; clipDayRowsToPeriod keeps/drops by the padded date window', async () => {
    const admin = world([VERY_LATE, OVERNIGHT, UNDATED, det('outside', { visit_date: '2026-06-20', end_date: '2026-06-20', time_in: '09:00:00', time_out: '10:00:00', submitted_at: '2026-06-20T02:00:00Z' })])
    const r = await fetchDayRows(admin as never, 'sa-1', saFetchBounds(P1.periodStart, P1.periodEnd))
    if (!r.ok) throw new Error('fetch failed')
    expect(r.rows.det.map((x) => x.id).sort()).toEqual(['overnight', 'very-late'])
    const wide = { fetchStartDate: '2026-04-01', fetchEndDate: '2026-06-30', startIso: '2026-04-01T00:00:00Z', endIso: '2026-07-01T00:00:00Z' }
    const u = await fetchDayRows(admin as never, 'sa-1', wide)
    if (!u.ok) throw new Error('fetch failed')
    expect(clipDayRowsToPeriod(u.rows, P1.periodStart, P1.periodEnd).det.map((x) => x.id).sort()).toEqual(['overnight', 'very-late'])
  })
  it('the det reads send a valid PostgREST column list (a stray quote/plus from string concatenation makes every day read fail, approvals included)', async () => {
    const real = world([]) as any
    const sent: Record<string, string> = {}
    const spy = { from: (t: string) => new Proxy(real.from(t), { get: (q, p) => (p === 'select' ? (c: string, ...a: unknown[]) => { sent[t] = c; return q.select(c, ...a) } : q[p]) }) }
    const r = await fetchDayRows(spy as never, 'sa-1', saFetchBounds(P1.periodStart, P1.periodEnd))
    expect(r.ok).toBe(true)
    for (const t of ['sa_inspections_det', 'sa_inspections_planet_sports_det']) {
      expect(sent[t]).toMatch(/^[a-z_]+(\([a-z_]+\))?(, [a-z_]+(\([a-z_]+\))?)*$/)
      expect(sent[t].split(', ')).toEqual(expect.arrayContaining(['logbook_recording_ok', 'guard_appraisal_done']))
    }
  })
  it('the day fingerprint of the 4th moves with the visit, the 5th is unchanged by it, and it is stable across delete-and-refile with identical content', () => {
    const P = ['2026-05-01', '2026-05-15'] as const
    const without = buildDayVisits(empty, ...P)
    const withV = buildDayVisits({ ...empty, det: [OVERNIGHT] }, ...P)
    expect(fingerprintDay(SUMMARY, withV.get('2026-05-04') ?? [], '2026-05-04')).not.toBe(fingerprintDay(SUMMARY, without.get('2026-05-04') ?? [], '2026-05-04'))
    expect(fingerprintDay(SUMMARY, withV.get('2026-05-05') ?? [], '2026-05-05')).toBe(fingerprintDay(SUMMARY, without.get('2026-05-05') ?? [], '2026-05-05'))
    const refiled = buildDayVisits({ ...empty, det: [{ ...OVERNIGHT, id: 'refiled', submitted_at: '2026-05-06T01:00:00Z' }] }, ...P)
    expect(fingerprintDay(SUMMARY, refiled.get('2026-05-04')!, '2026-05-04')).toBe(fingerprintDay(SUMMARY, withV.get('2026-05-04')!, '2026-05-04'))
  })
  it('parity: the day page and the ledger agree on the visit start', async () => {
    const admin = world([OVERNIGHT, VERY_LATE])
    const ledger = await loadSaPayrollLedgerStrict(admin as never, P1)
    const day = await loadDayVisits(admin as never, P1)
    if (!day.ok) throw new Error('day load failed')
    const ledgerStarts = ledger.summary.activities.filter((a) => a.kind === 'inspection_det').map((a) => a.startAt).sort()
    const dayStarts = [...day.byDay.values()].flat().filter((v) => v.source === 'det_mcdo').map((v) => v.arrivedAt as string).sort()
    expect(dayStarts).toEqual(ledgerStarts)
    expect(dayStarts.map(phtDateOf)).toEqual(['2026-05-04', '2026-05-14'])
  })
})
