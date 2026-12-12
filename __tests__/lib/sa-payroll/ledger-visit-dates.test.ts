// SP inspections with a typed visit span (visit_date/end_date/start_time/end_time) are credited at that span, not at
// submit time. Runs the REAL single-SA and batch loaders over an in-memory PostgREST stand-in (which honours .or()),
// so a late-submitted dated visit that the old submitted_at-only read would MISS is proven through the actual filters.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { loadStrictLedgersForPairs, saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'

const P1 = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const P2 = { saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }
const DET = { name: 'MCDO ALPHA', client_id: 'c1', clients: { name: "McDonald's PH" } }

const legacy = (id: string, submitted_at: string, mins: number, sa_id = 'sa-1') =>
  ({ id, sa_id, submitted_at, time_spent_mins: mins, store_id: 'd1', visit_date: null, end_date: null, start_time: '09:00', end_time: '10:00', detachments: DET })
const dated = (id: string, o: { visit_date: string; end_date: string; start_time: string; end_time: string; submitted_at: string; sa_id?: string }) =>
  ({ id, sa_id: o.sa_id ?? 'sa-1', store_id: 'd1', time_spent_mins: 999, detachments: DET, ...o })

function world(sp: unknown[]) {
  return memorySupabase({
    sa_inspections_sp: sp as never[],
    sa_inspections_planet_sports_sp: [], sa_inspections_det: [], sa_inspections_planet_sports_det: [],
    sa_other_activities: [], sa_critical_incidents: [], sa_soundoffs: [], dtr_entries: [], app_settings: [],
  }).client
}
const spans = (s: { activities: Array<{ kind: string; startAt: string; mins: number }> }) =>
  s.activities.filter((a) => a.kind === 'inspection_sp').map((a) => ({ startAt: a.startAt, mins: a.mins }))

// Submitted 4 days after the visit, inside the fetch window.
const LATE = dated('late', { visit_date: '2026-05-06', end_date: '2026-05-06', start_time: '10:00', end_time: '11:00', submitted_at: '2026-05-10T09:00:00Z' })
// Submitted 3 weeks after the visit, long after the period's fetch window closes (restored draft / offline replay).
const VERY_LATE = dated('very-late', { visit_date: '2026-05-14', end_date: '2026-05-14', start_time: '14:00', end_time: '14:45', submitted_at: '2026-06-05T02:00:00Z' })
// 23:30 on the 15th (last day of P1) to 00:30 on the 16th (first day of P2).
const OVERNIGHT = dated('overnight', { visit_date: '2026-05-15', end_date: '2026-05-16', start_time: '23:30', end_time: '00:30', submitted_at: '2026-05-16T02:00:00Z' })

describe('dated SP visits are credited at the typed span', () => {
  it('single loader: a visit submitted 4 days late sits at its own span, not at submit time', async () => {
    const r = await loadSaPayrollLedgerStrict(world([LATE]), P1)
    expect(spans(r.summary)).toEqual([{ startAt: '2026-05-06T02:00:00.000Z', mins: 60 }])
  })

  it('single loader: a dated visit submitted AFTER the fetch window is still read and credited', async () => {
    const r = await loadSaPayrollLedgerStrict(world([VERY_LATE]), P1)
    expect(spans(r.summary)).toEqual([{ startAt: '2026-05-14T06:00:00.000Z', mins: 45 }])
    expect(r.rows.sp.map((x) => x.id)).toEqual(['very-late'])
  })

  it('batch loader: the same late visits are read and credited', async () => {
    const m = await loadStrictLedgersForPairs(world([LATE, VERY_LATE]), [P1])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([
      { startAt: '2026-05-06T02:00:00.000Z', mins: 60 },
      { startAt: '2026-05-14T06:00:00.000Z', mins: 45 },
    ])
  })

  it('a legacy row submitted in the same window keeps the submit-time rule', async () => {
    const r = await loadSaPayrollLedgerStrict(world([legacy('old', '2026-05-03T02:00:00Z', 30)]), P1)
    expect(spans(r.summary)).toEqual([{ startAt: '2026-05-03T01:30:00.000Z', mins: 30 }])
  })

  it('a legacy row submitted after the window stays out (only dated rows widen the read)', async () => {
    const r = await loadSaPayrollLedgerStrict(world([legacy('old-late', '2026-06-05T02:00:00Z', 30)]), P1)
    expect(spans(r.summary)).toEqual([])
  })

  it('parity: single-SA and batch give the same summary AND fingerprint on one mixed fixture', async () => {
    const sp = [
      LATE, VERY_LATE, OVERNIGHT,
      legacy('old', '2026-05-03T02:00:00Z', 30),
      legacy('old-late', '2026-06-05T02:00:00Z', 30),
      dated('dated-outside', { visit_date: '2026-04-02', end_date: '2026-04-02', start_time: '09:00', end_time: '10:00', submitted_at: '2026-05-08T02:00:00Z' }),
      dated('other-sa', { visit_date: '2026-05-07', end_date: '2026-05-07', start_time: '09:00', end_time: '10:00', submitted_at: '2026-06-09T02:00:00Z', sa_id: 'sa-2' }),
    ]
    for (const pair of [P1, P2]) {
      const single = await loadSaPayrollLedgerStrict(world(sp), pair)
      const batch = (await loadStrictLedgersForPairs(world(sp), [P1, P2])).get(saLedgerPairKey(pair))!
      expect(batch.summary).toEqual(single.summary)
      expect(batch.fingerprint).toBe(single.fingerprint)
    }
  })
})

describe('overnight visit across a period boundary is credited once, in full, to its start date', () => {
  it('60 min in the period holding the 15th, 0 in the next - never twice', async () => {
    const sp = [OVERNIGHT]
    const m = await loadStrictLedgersForPairs(world(sp), [P1, P2])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([{ startAt: '2026-05-15T15:30:00.000Z', mins: 60 }])
    expect(spans(m.get(saLedgerPairKey(P2))!.summary)).toEqual([])
    const s1 = await loadSaPayrollLedgerStrict(world(sp), P1)
    const s2 = await loadSaPayrollLedgerStrict(world(sp), P2)
    expect(spans(s1.summary)).toEqual([{ startAt: '2026-05-15T15:30:00.000Z', mins: 60 }])
    expect(spans(s2.summary)).toEqual([])
  })
})

describe('all-undated data is unchanged by the visit-date work', () => {
  it('pins the fingerprint of an all-legacy fixture (computed before the change)', async () => {
    const r = await loadSaPayrollLedgerStrict(world([
      legacy('a', '2026-05-03T02:00:00Z', 30), legacy('b', '2026-05-09T11:15:00Z', 75), legacy('c', '2026-05-15T15:59:00Z', 20),
    ]), P1)
    expect(r.fingerprint).toBe('45a1431305dddeecc84ffcaed9b4383ab471f67ccb795de75658b26d00c63f88')
  })
})
