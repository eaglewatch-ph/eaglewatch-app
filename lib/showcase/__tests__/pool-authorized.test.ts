import { describe, it, expect } from 'vitest'
import { sumPoolAuthorized } from '../pool-authorized'
import type { PoolMemberRow } from '@/lib/detachments/pools'
import type { IdofEntry } from '@/types/master-lists'

const DS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const
const TODAY = '2026-10-14' // a Wednesday; every fixture is flat across the week

function idof(detId: string, o: { ds?: number; ns?: number; req?: 'increase' | 'decrease' }): IdofEntry {
  const row: Record<string, unknown> = {
    detachment_id: detId, post_type: 'permanent', request_type: o.req ?? 'increase', start_date: '2026-01-01', end_date: null,
  }
  DS.forEach((k) => { row[k] = o.ds ?? 0 })
  NS.forEach((k) => { row[k] = o.ns ?? 0 })
  return row as unknown as IdofEntry
}
const det = (id: string, over: Partial<PoolMemberRow> = {}): PoolMemberRow => ({
  id, name: id.toUpperCase(), parent_detachment_id: null, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: null, ...over,
})

const NONE: ReadonlySet<string> = new Set()

describe('sumPoolAuthorized (public showcase "guards deployed")', () => {
  it('unlinked detachments sum exactly like the old per-detachment total', () => {
    const rows = [det('a'), det('b')]
    expect(sumPoolAuthorized(rows, [idof('a', { ds: 2, ns: 1 }), idof('b', { ds: 4 })], TODAY, NONE)).toBe(3 + 4)
  })

  // a pool counts once — Σ of per-member clamps can exceed the pooled per-shift clamp (spec §5.1 example: 8 vs 5)
  it('a pool counts once: the pooled per-shift clamp, not the sum of per-member clamps', () => {
    const rows = [det('m'), det('s', { parent_detachment_id: 'm' })]
    const lines = [
      idof('m', { ds: 3, req: 'decrease' }),  // main day shift -3
      idof('m', { ns: 3 }),                    // main night shift +3
      idof('s', { ds: 5 }),                    // sub day shift +5
    ]
    // per member: main max(0,-3)+3 = 3, sub 5 → 8.  pooled: DS 5-3 = 2, NS 3 → 5.
    expect(sumPoolAuthorized(rows, lines, TODAY, NONE)).toBe(5)
  })

  it('a terminated main leaves its sub as a stand-alone detachment', () => {
    const rows = [det('s', { parent_detachment_id: 'gone' })] // the main is not an active row at all
    expect(sumPoolAuthorized(rows, [idof('s', { ds: 5 })], TODAY, NONE)).toBe(5)
  })

  it('an active detachment past its end_date is not in any pool but still counts its own posts (unchanged behaviour)', () => {
    const rows = [det('x', { end_date: '2026-10-01' })]
    expect(sumPoolAuthorized(rows, [idof('x', { ds: 2, ns: 2 })], TODAY, NONE)).toBe(4)
  })

  // Catches (#2336): a saved-count sub (no IDOF) contributing 0 to its main's pool, so the published headcount undercounts.
  it('a saved-count sub adds its saved count to its main\'s pool', () => {
    const rows = [det('m'), det('s', { parent_detachment_id: 'm', ds_count: 1, ns_count: 0 })]
    expect(sumPoolAuthorized(rows, [idof('m', { ds: 3 })], TODAY, new Set(['m']))).toBe(4)
  })

  // Catches: a store whose only permanent IDOF ENDED (absent from the date-filtered rows) reviving its saved count.
  it('a store covered only by an ended permanent IDOF (not in the rows) stays at 0, not its saved ds=3', () => {
    expect(sumPoolAuthorized([det('x', { ds_count: 3 })], [], TODAY, new Set(['x']))).toBe(0)
  })

  it('no detachments, no total', () => {
    expect(sumPoolAuthorized([], [], TODAY, NONE)).toBe(0)
  })
})
