// Detachment inspections (sa_inspections_det + sa_inspections_planet_sports_det) are credited at their dated
// visit span [visit_date time_in, end_date time_out] PHT, in full, to the START date - exactly like dated SP visits.
// `inspection_time` was never written (the column was dropped in 20270101100000), so the old reader (which keyed on it) credited nothing. Runs the REAL single-SA
// and batch loaders over the in-memory PostgREST stand-in.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { loadStrictLedgersForPairs, saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'

const P1 = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const P2 = { saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }
const DET = { name: 'MCDO ALPHA', client_id: 'c1', clients: { name: "McDonald's PH" } }

type DetOpts = { visit_date: string | null; end_date: string | null; time_in: string | null; time_out: string | null; submitted_at: string; sa_id?: string; detachment_id?: string }
const det = (id: string, o: DetOpts) => ({ id, sa_id: o.sa_id ?? 'sa-1', detachment_id: 'd1', time_spent_mins: 999, detachments: DET, ...o })

function world(detRows: unknown[], psDetRows: unknown[] = []) {
  return memorySupabase({
    sa_inspections_sp: [], sa_inspections_planet_sports_sp: [],
    sa_inspections_det: detRows as never[], sa_inspections_planet_sports_det: psDetRows as never[],
    sa_other_activities: [], sa_critical_incidents: [], sa_soundoffs: [], dtr_entries: [], app_settings: [],
  }).client
}
const spans = (s: { activities: Array<{ kind: string; startAt: string; mins: number }> }) =>
  s.activities.filter((a) => a.kind === 'inspection_det').map((a) => ({ startAt: a.startAt, mins: a.mins }))

// Filed 4 days after the visit, inside the fetch window.
const LATE = det('late', { visit_date: '2026-05-06', end_date: '2026-05-06', time_in: '10:00:00', time_out: '11:00:00', submitted_at: '2026-05-10T09:00:00Z' })
// Filed 3 weeks after the visit, long after the period's fetch window closes.
const VERY_LATE = det('very-late', { visit_date: '2026-05-14', end_date: '2026-05-14', time_in: '14:00:00', time_out: '14:45:00', submitted_at: '2026-06-05T02:00:00Z' })
// 23:30 on the 15th (last day of P1) to 00:30 on the 16th (first day of P2).
const OVERNIGHT = det('overnight', { visit_date: '2026-05-15', end_date: '2026-05-16', time_in: '23:30:00', time_out: '00:30:00', submitted_at: '2026-05-16T02:00:00Z' })

describe('dated det visits are credited at the typed span', () => {
  it('single loader: a visit filed 4 days late sits at its own span', async () => {
    const r = await loadSaPayrollLedgerStrict(world([LATE]), P1)
    expect(spans(r.summary)).toEqual([{ startAt: '2026-05-06T02:00:00.000Z', mins: 60 }])
  })

  it('batch loader: the same visit is credited', async () => {
    const m = await loadStrictLedgersForPairs(world([LATE]), [P1])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([{ startAt: '2026-05-06T02:00:00.000Z', mins: 60 }])
  })

  it('a visit filed 3 weeks late is still fetched by visit_date (both loaders, both tables)', async () => {
    const r = await loadSaPayrollLedgerStrict(world([VERY_LATE], []), P1)
    expect(spans(r.summary)).toEqual([{ startAt: '2026-05-14T06:00:00.000Z', mins: 45 }])
    const ps = await loadSaPayrollLedgerStrict(world([], [VERY_LATE]), P1)
    expect(spans(ps.summary)).toEqual([{ startAt: '2026-05-14T06:00:00.000Z', mins: 45 }])
    const m = await loadStrictLedgersForPairs(world([LATE], [VERY_LATE]), [P1])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([
      { startAt: '2026-05-06T02:00:00.000Z', mins: 60 },
      { startAt: '2026-05-14T06:00:00.000Z', mins: 45 },
    ])
  })

  it('an undated row (even with time_in/time_out) is never credited', async () => {
    const undated = det('undated', { visit_date: null, end_date: null, time_in: '10:00:00', time_out: '11:00:00', submitted_at: '2026-05-06T09:00:00Z' })
    expect(spans((await loadSaPayrollLedgerStrict(world([undated]), P1)).summary)).toEqual([])
    const m = await loadStrictLedgersForPairs(world([undated]), [P1])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([])
  })

  it('an invalid stored span is skipped, no throw', async () => {
    const bad = det('bad', { visit_date: '2026-05-06', end_date: '2026-05-06', time_in: '11:00:00', time_out: '10:00:00', submitted_at: '2026-05-06T09:00:00Z' })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadSaPayrollLedgerStrict(world([bad]), P1)
    expect(spans(r.summary)).toEqual([])
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })

  it('joint visit: two SAs, same detachment and minutes - each SA counts their own, neither loses minutes', async () => {
    const a = det('a', { visit_date: '2026-05-06', end_date: '2026-05-06', time_in: '10:00:00', time_out: '11:00:00', submitted_at: '2026-05-06T04:00:00Z', sa_id: 'sa-1' })
    const b = det('b', { visit_date: '2026-05-06', end_date: '2026-05-06', time_in: '10:02:00', time_out: '11:00:00', submitted_at: '2026-05-06T04:03:00Z', sa_id: 'sa-2' })
    const sa2 = { saId: 'sa-2', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
    const single1 = await loadSaPayrollLedgerStrict(world([a, b]), P1)
    const single2 = await loadSaPayrollLedgerStrict(world([a, b]), sa2)
    expect(spans(single1.summary)).toEqual([{ startAt: '2026-05-06T02:00:00.000Z', mins: 60 }])
    expect(spans(single2.summary)).toEqual([{ startAt: '2026-05-06T02:02:00.000Z', mins: 58 }])
    const m = await loadStrictLedgersForPairs(world([a, b]), [P1, sa2])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([{ startAt: '2026-05-06T02:00:00.000Z', mins: 60 }])
    expect(spans(m.get(saLedgerPairKey(sa2))!.summary)).toEqual([{ startAt: '2026-05-06T02:02:00.000Z', mins: 58 }])
  })

  it('parity: single-SA and batch give the same summary AND fingerprint on one mixed fixture', async () => {
    const rows = [
      LATE, VERY_LATE, OVERNIGHT,
      det('undated', { visit_date: null, end_date: null, time_in: '09:00:00', time_out: '10:00:00', submitted_at: '2026-05-08T02:00:00Z' }),
      det('outside', { visit_date: '2026-04-02', end_date: '2026-04-02', time_in: '09:00:00', time_out: '10:00:00', submitted_at: '2026-05-08T02:00:00Z' }),
      det('other-sa', { visit_date: '2026-05-07', end_date: '2026-05-07', time_in: '09:00:00', time_out: '10:00:00', submitted_at: '2026-06-09T02:00:00Z', sa_id: 'sa-2' }),
    ]
    for (const pair of [P1, P2]) {
      const single = await loadSaPayrollLedgerStrict(world(rows), pair)
      const batch = (await loadStrictLedgersForPairs(world(rows), [P1, P2])).get(saLedgerPairKey(pair))!
      expect(batch.summary).toEqual(single.summary)
      expect(batch.fingerprint).toBe(single.fingerprint)
    }
  })
})

describe('overnight det visit across a period boundary is credited once, in full, to its start date', () => {
  it('60 min in the period holding the 15th, 0 in the next - never twice', async () => {
    const m = await loadStrictLedgersForPairs(world([OVERNIGHT]), [P1, P2])
    expect(spans(m.get(saLedgerPairKey(P1))!.summary)).toEqual([{ startAt: '2026-05-15T15:30:00.000Z', mins: 60 }])
    expect(spans(m.get(saLedgerPairKey(P2))!.summary)).toEqual([])
    const s1 = await loadSaPayrollLedgerStrict(world([OVERNIGHT]), P1)
    const s2 = await loadSaPayrollLedgerStrict(world([OVERNIGHT]), P2)
    expect(spans(s1.summary)).toEqual([{ startAt: '2026-05-15T15:30:00.000Z', mins: 60 }])
    expect(spans(s2.summary)).toEqual([])
  })
})
