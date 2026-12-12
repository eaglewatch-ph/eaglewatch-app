// Parity of the day-drift scanner's data path with the approve gate's: ONE union fetch per SA, clipped per DMC, must hand
// buildDayVisits (and so fingerprintDay) exactly what the gate's single per-period query would have returned. Real
// fetchDayRows / loadDayVisits / buildDayVisits over the in-memory PostgREST stand-in; the clipper is never mocked.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'
import { buildDayVisits, clipDayRowsToPeriod, fetchDayRows, loadDayVisits, type DayRows } from '@/lib/sa-payroll/day-data'

const SA = 'sa-1'
const P1 = { periodStart: '2026-11-01', periodEnd: '2026-11-15' }
const P2 = { periodStart: '2026-11-16', periodEnd: '2026-11-30' }
const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary

const legacySp = (id: string, submitted_at: string, time_spent_mins: number) =>
  ({ id, sa_id: SA, deleted_at: null, submitted_at, time_spent_mins, store_id: 'd1', visit_date: null, end_date: null, start_time: null, end_time: null, detachments: { name: 'McDo A' }, rm_mic_concerns: `note ${id}` })
const datedSp = (id: string, o: { visit_date: string; end_date: string; start_time: string; end_time: string; submitted_at: string }) =>
  ({ id, sa_id: SA, deleted_at: null, store_id: 'd1', time_spent_mins: 30, detachments: { name: 'McDo A' }, ...o })
const det = (id: string, visit_date: string) =>
  ({ id, sa_id: SA, deleted_at: null, visit_date, end_date: visit_date, time_in: '10:00:00', time_out: '10:20:00', time_spent_mins: 20, detachment_id: 'd2', detachments: { name: 'Det B' }, remarks: `r ${id}` })
const other = (id: string, activity_date: string, end_date: string | null, time_in: string, time_out: string) =>
  ({ id, sa_id: SA, activity_date, end_date, time_in, time_out, category: 'cctv_review', findings: `f ${id}`, detachment_id: null, detachments: null })
const incident = (id: string, incident_date: string) =>
  ({ id, sa_id: SA, deleted_at: null, incident_date, time_spent_mins: 10, risk_category: 'red', detachment_id: 'd2', detachments: { name: 'Det B' } })
const soundoff = (id: string, submitted_at: string) =>
  ({ id, sa_id: SA, deleted_at: null, submitted_at, type: 'start', status: 'on_duty', shift: 'DS' })

// Fixtures at every boundary of P1 = Nov 1-15: saFetchBounds => dates [Oct 31, Nov 16], instants [Oct 31 00:00Z, Nov 17 00:00Z).
const TABLES = {
  sa_inspections_sp: [
    legacySp('codex-legacy', '2026-11-17T00:00:00Z', 2880),                     // submitted exactly at P1's endIso, starts Nov 15 00:00Z: NOT P1's, but inside the union
    legacySp('legacy-in', '2026-11-10T02:00:00Z', 60),
    legacySp('legacy-just-before-end', '2026-11-16T23:59:59Z', 30),
    datedSp('late-dated', { visit_date: '2026-11-14', end_date: '2026-11-14', start_time: '14:00', end_time: '14:45', submitted_at: '2026-12-05T02:00:00Z' }),   // typed into P1, submitted long after
    datedSp('dated-out-submitted-in', { visit_date: '2026-11-20', end_date: '2026-11-20', start_time: '09:00', end_time: '09:30', submitted_at: '2026-11-10T02:00:00Z' }),
    datedSp('dated-on-fetch-end', { visit_date: '2026-11-16', end_date: '2026-11-16', start_time: '09:00', end_time: '09:30', submitted_at: '2026-11-25T02:00:00Z' }),
    datedSp('dated-past-fetch-end', { visit_date: '2026-11-17', end_date: '2026-11-17', start_time: '09:00', end_time: '09:30', submitted_at: '2026-11-17T05:00:00Z' }),
  ],
  sa_inspections_planet_sports_sp: [legacySp('ps-sp', '2026-11-05T03:00:00Z', 45)],
  sa_inspections_det: [
    det('det-first-instant', '2026-10-31'), det('det-before', '2026-10-30'),
    det('det-in', '2026-11-03'), det('det-on-fetch-end', '2026-11-16'), det('det-at-end', '2026-11-17'), det('det-p2', '2026-11-20'),
  ],
  sa_inspections_planet_sports_det: [det('ps-det', '2026-11-15')],
  sa_other_activities: [
    other('multi-day', '2026-11-15', '2026-11-16', '22:00:00', '02:00:00'),    // crosses the period end
    other('on-fetch-end', '2026-11-16', null, '09:00:00', '10:00:00'),
    other('past-fetch-end', '2026-11-17', null, '09:00:00', '10:00:00'),
    other('before-fetch-start', '2026-10-30', '2026-11-01', '22:00:00', '02:00:00'),
  ],
  sa_critical_incidents: [incident('inc-in', '2026-11-05T05:00:00Z'), incident('inc-at-end', '2026-11-17T00:00:00Z')],
  sa_soundoffs: [
    soundoff('so-pht-midnight-start', '2026-10-31T16:00:00Z'),   // 00:00 PHT on Nov 1: the first minute of P1
    soundoff('so-pht-midnight-end', '2026-11-15T16:00:00Z'),     // 00:00 PHT on Nov 16: outside P1, inside its fetch window
    soundoff('so-at-end', '2026-11-17T00:00:00Z'),               // exactly P1's endIso (exclusive)
    soundoff('so-first-instant', '2026-10-31T00:00:00Z'),
    soundoff('so-in', '2026-11-08T01:00:00Z'),
  ],
}
const world = () => memorySupabase(TABLES as never).client
const boundsOf = (p: { periodStart: string; periodEnd: string }) => saFetchBounds(p.periodStart, p.periodEnd)
const union = () => {
  const a = boundsOf(P1), b = boundsOf(P2)
  return { fetchStartDate: a.fetchStartDate, fetchEndDate: b.fetchEndDate, startIso: a.startIso, endIso: b.endIso }
}
const ids = (r: DayRows) => Object.fromEntries(Object.entries(r).map(([k, rows]) => [k, (rows as { id: string }[]).map((x) => x.id).sort()]))

describe('clipDayRowsToPeriod: the union fetch clipped to a period equals that period\'s own query', () => {
  it.each([['P1', P1], ['P2', P2]])('%s: raw rows, grouped visits and every day\'s fingerprint are identical', async (_n, P) => {
    const admin = world()
    const u = await fetchDayRows(admin, SA, union())
    const single = await fetchDayRows(admin, SA, boundsOf(P))
    expect(u.ok && single.ok).toBe(true)
    if (!u.ok || !single.ok) return
    const clipped = clipDayRowsToPeriod(u.rows, P.periodStart, P.periodEnd)
    expect(ids(clipped)).toEqual(ids(single.rows))
    const a = buildDayVisits(clipped, P.periodStart, P.periodEnd)
    const b = buildDayVisits(single.rows, P.periodStart, P.periodEnd)
    expect(a).toEqual(b)
    for (const day of new Set([...a.keys(), ...b.keys()])) {
      expect(fingerprintDay(SUMMARY, a.get(day) ?? [], day)).toBe(fingerprintDay(SUMMARY, b.get(day) ?? [], day))
    }
  })

  it('Codex\'s legacy SP row (submitted Nov 17 00:00Z, 2880 min) is in the union but NOT in the Nov 1-15 period; unclipped it would corrupt Nov 15', async () => {
    const admin = world()
    const u = await fetchDayRows(admin, SA, union())
    if (!u.ok) throw new Error('union fetch failed')
    expect(u.rows.sp.map((r) => r.id)).toContain('codex-legacy')
    const clipped = clipDayRowsToPeriod(u.rows, P1.periodStart, P1.periodEnd)
    expect(clipped.sp.map((r) => r.id)).not.toContain('codex-legacy')
    const unclipped = buildDayVisits(u.rows, P1.periodStart, P1.periodEnd).get('2026-11-15')?.map((v) => v.id) ?? []
    expect(unclipped).toContain('codex-legacy')                                           // the bug the clip prevents
    expect(buildDayVisits(clipped, P1.periodStart, P1.periodEnd).get('2026-11-15')?.map((v) => v.id) ?? []).not.toContain('codex-legacy')
  })

  it('a late dated inspection (visit_date in the period, submitted after endIso) is kept by the visit_date arm', async () => {
    const u = await fetchDayRows(world(), SA, union())
    if (!u.ok) throw new Error('union fetch failed')
    const sp = clipDayRowsToPeriod(u.rows, P1.periodStart, P1.periodEnd).sp.map((r) => r.id)
    expect(sp).toContain('late-dated')
    expect(sp).toContain('dated-out-submitted-in')       // the submitted_at arm of spWindowOr keeps it even though it is dated outside
    expect(sp).toContain('dated-on-fetch-end')           // visit_date = fetchEndDate is inclusive
    expect(sp).not.toContain('dated-past-fetch-end')
  })

  it('PHT midnight and the exclusive/inclusive instants: endIso is exclusive, the first instant inclusive, compared as epochs', async () => {
    const u = await fetchDayRows(world(), SA, union())
    if (!u.ok) throw new Error('union fetch failed')
    const c = clipDayRowsToPeriod(u.rows, P1.periodStart, P1.periodEnd)
    expect(c.soundoffs.map((r) => r.id).sort()).toEqual(['so-first-instant', 'so-in', 'so-pht-midnight-end', 'so-pht-midnight-start'])
    expect(c.det.map((r) => r.id).sort()).toEqual(['det-first-instant', 'det-in', 'det-on-fetch-end'])
    expect(c.incidents.map((r) => r.id)).toEqual(['inc-in'])
  })

  it('a multi-day other activity crossing the period end is kept on its start date; date bounds are inclusive both ends', async () => {
    const u = await fetchDayRows(world(), SA, union())
    if (!u.ok) throw new Error('union fetch failed')
    expect(clipDayRowsToPeriod(u.rows, P1.periodStart, P1.periodEnd).other.map((r) => r.id).sort()).toEqual(['multi-day', 'on-fetch-end'])
  })

  it('compares a +00:00-suffixed timestamp (what PostgREST returns) as an instant, not as a string', () => {
    const rows: DayRows = { sp: [], spPs: [], other: [], incidents: [], det: [], detPs: [],
      soundoffs: [
        { id: 'at-end', submitted_at: '2026-11-17T00:00:00+00:00' },       // string-compares BELOW '...T00:00:00Z' yet is the same instant: excluded
        { id: 'first', submitted_at: '2026-10-31T00:00:00+00:00' },
      ] }
    expect(clipDayRowsToPeriod(rows, P1.periodStart, P1.periodEnd).soundoffs.map((r) => r.id)).toEqual(['first'])
  })
})

describe('loadDayVisits keeps its external behaviour', () => {
  it('returns exactly buildDayVisits(rows the period query returns)', async () => {
    const admin = world()
    const got = await loadDayVisits(admin, { saId: SA, periodStart: P1.periodStart, periodEnd: P1.periodEnd })
    const single = await fetchDayRows(admin, SA, boundsOf(P1))
    if (!got.ok || !single.ok) throw new Error('load failed')
    expect(got.byDay).toEqual(buildDayVisits(single.rows, P1.periodStart, P1.periodEnd))
    expect(got.byDay.get('2026-11-15')?.map((v) => v.id)).not.toContain('codex-legacy')
  })
  it('a failed read is still { ok: false }', async () => {
    const admin = memorySupabase(TABLES as never, { fail: [{ table: 'sa_soundoffs' }] }).client
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await loadDayVisits(admin, { saId: SA, ...P1 })).toEqual({ ok: false })
      expect(await fetchDayRows(admin, SA, boundsOf(P1))).toEqual({ ok: false })
    } finally { spy.mockRestore() }
  })
})
