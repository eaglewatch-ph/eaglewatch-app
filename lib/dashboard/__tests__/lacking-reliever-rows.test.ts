import { describe, it, expect } from 'vitest'
import { lackingRelieverRows, type LackingSnapRow, type LackingDetInfo } from '../lacking-reliever-rows'
import type { SnapshotPoolColumns } from '@/lib/demand/snapshot-read'

const LEGACY0 = {
  on_duty_count: 0, regular_ds_count: 0, regular_ns_count: 0, augment_ds_count: 0, augment_ns_count: 0,
  gd_dow_reductions: 0, required_relievers_count: null, actual_reliever: null,
}
const POOL0: SnapshotPoolColumns = {
  pool_detachment_id: null, pool_on_duty: 0, pool_incoming: 0, pool_reg_ds: 0, pool_reg_ns: 0, pool_aug_ds: 0, pool_aug_ns: 0,
  pool_week_peak_ds: 0, pool_week_peak_ns: 0, pool_week_red: 0, pool_today_red: 0, pool_k: 4, pool_reliever_demand_frac: 0, pool_member_count: 2,
}
const NULLPOOL: SnapshotPoolColumns = {
  pool_detachment_id: null, pool_on_duty: null, pool_incoming: null, pool_reg_ds: null, pool_reg_ns: null, pool_aug_ds: null, pool_aug_ns: null,
  pool_week_peak_ds: null, pool_week_peak_ns: null, pool_week_red: null, pool_today_red: null, pool_k: null, pool_reliever_demand_frac: null, pool_member_count: null,
}
// A typed snapshot-row factory: every column present, overrides win.
function snap(id: string, over: Partial<LackingSnapRow> = {}): LackingSnapRow {
  return { detachment_id: id, ...LEGACY0, ...POOL0, ...over }
}
const det = (name: string, over: Partial<LackingDetInfo> = {}): LackingDetInfo => ({
  name, reliever_ratio: '4:1', clientName: 'Accenture', ...over,
})

const rows: LackingSnapRow[] = [
  snap('m', { pool_detachment_id: 'm', pool_week_peak_ds: 30, pool_on_duty: 34, pool_reg_ds: 30, pool_reliever_demand_frac: 7.5 }),
  snap('s', { ...NULLPOOL, pool_detachment_id: 'm' }),
]
const dets = new Map([
  ['m', det('Cybergate')],
  ['s', det('Cybergate ADHOC')],
])

describe('lackingRelieverRows', () => {
  it('stamped pool row: floor of the weekly demand minus today’s cushion (never Math.ceil); the stamped sub row is skipped', () => {
    // main: week peak 30 @4:1 → 7; cushion 34 − 30 = 4 → lacking 3
    expect(lackingRelieverRows(rows, dets, 'default')).toEqual([
      { id: 'm', name: 'Cybergate (+1 sub)', clientName: 'Accenture', required: 7, lacking: 3 },
    ])
  })

  it('4:1 / 6:1 override modes use the pool weekly basis at the fixed ratio', () => {
    expect(lackingRelieverRows(rows, dets, 6)).toEqual([
      { id: 'm', name: 'Cybergate (+1 sub)', clientName: 'Accenture', required: 5, lacking: 1 },
    ])
    // 4:1 override on a main stored at 6:1 → the fixed ratio wins, not the stored K
    const at6 = [snap('m', { pool_detachment_id: 'm', pool_member_count: 1, pool_k: 6, pool_week_peak_ds: 30, pool_on_duty: 30, pool_reg_ds: 30 })]
    expect(lackingRelieverRows(at6, new Map([['m', det('M', { reliever_ratio: '6:1' })]]), 4)).toEqual([
      { id: 'm', name: 'M', clientName: 'Accenture', required: 7, lacking: 7 },
    ])
  })

  it('fractional weekly demand floors (30 posts at 4:1 is 7, never Math.ceil\'s 8)', () => {
    const [r] = lackingRelieverRows([snap('m', { pool_detachment_id: 'm', pool_week_peak_ds: 30, pool_on_duty: 30, pool_reg_ds: 30 })], new Map([['m', det('M')]]), 'default')
    expect(r.required).toBe(7)
  })

  it('legacy row (before the first pooled snapshot): floor(required_relievers_count) − actual_reliever', () => {
    const legacy = [snap('u', { ...NULLPOOL, required_relievers_count: 2.75, actual_reliever: 1 })]
    const d = new Map([['u', det('U', { clientName: null })]])
    expect(lackingRelieverRows(legacy, d, 'default')).toEqual([{ id: 'u', name: 'U', clientName: null, required: 2, lacking: 1 }]) // was ceil → 3 / 2
  })

  it('legacy row whose numeric columns arrive as strings (PostgREST numeric): "2.75" still counts', () => {
    const legacy = [snap('u', { ...NULLPOOL, required_relievers_count: '2.75' as unknown as number, actual_reliever: '1' as unknown as number })]
    expect(lackingRelieverRows(legacy, new Map([['u', det('U')]]), 'default')).toEqual([{ id: 'u', name: 'U', clientName: 'Accenture', required: 2, lacking: 1 }])
  })

  it('legacy row in an override mode: floor((regular_ds + regular_ns) / ratio) − actual_reliever', () => {
    const legacy = [snap('u', { ...NULLPOOL, regular_ds_count: 20, regular_ns_count: 7, actual_reliever: 1 })]
    const d = new Map([['u', det('U')]])
    expect(lackingRelieverRows(legacy, d, 4)).toEqual([{ id: 'u', name: 'U', clientName: 'Accenture', required: 6, lacking: 5 }]) // 27/4 = 6.75 → 6
  })

  it('never NaN: a legacy row with null / zero regular counts, a null required count, a stamped row with pool_k NULL', () => {
    const odd = [
      snap('a', { ...NULLPOOL, regular_ds_count: null as unknown as number, regular_ns_count: null as unknown as number }),
      snap('b', { ...NULLPOOL, regular_ds_count: 0, regular_ns_count: 0 }),
      snap('c', { ...NULLPOOL, required_relievers_count: null, actual_reliever: null }),
      snap('d', { pool_detachment_id: 'd', pool_k: null, pool_week_peak_ds: 30, pool_on_duty: 0, pool_reg_ds: 30 }),
    ]
    const d = new Map(['a', 'b', 'c', 'd'].map((id) => [id, det(id)]))
    // default mode: the stamped NULL K is a pool with no ratio → required 0, lacking 0
    expect(lackingRelieverRows(odd, d, 'default')).toEqual([])
    // override mode: rows a,b,c are legacy with no regular counts / required count → nothing, no NaN
    const rows6 = lackingRelieverRows(odd, d, 6)
    expect(rows6.map((r) => r.id)).toEqual(['d'])
    for (const r of rows6) { expect(Number.isFinite(r.required)).toBe(true); expect(Number.isFinite(r.lacking)).toBe(true) }
  })

  it('stamped pool_k delivered as a string ("4") reads as K = 4', () => {
    const r = lackingRelieverRows([snap('m', { pool_detachment_id: 'm', pool_member_count: 1, pool_k: '4', pool_week_peak_ds: 8, pool_on_duty: 8, pool_reg_ds: 8 })], new Map([['m', det('M')]]), 'default')
    expect(r).toEqual([{ id: 'm', name: 'M', clientName: 'Accenture', required: 2, lacking: 2 }])
  })

  it('skips snapshot rows of detachments that are not in the active set; sorts by lacking, largest first', () => {
    const many = [
      snap('x', { pool_detachment_id: 'x', pool_week_peak_ds: 8, pool_reg_ds: 8, pool_on_duty: 8 }),
      snap('y', { pool_detachment_id: 'y', pool_week_peak_ds: 40, pool_reg_ds: 40, pool_on_duty: 40 }),
      snap('gone', { pool_detachment_id: 'gone', pool_week_peak_ds: 40, pool_reg_ds: 40, pool_on_duty: 0 }),
    ]
    const d = new Map([['x', det('X')], ['y', det('Y')]])
    expect(lackingRelieverRows(many, d, 'default').map((r) => [r.id, r.lacking])).toEqual([['y', 10], ['x', 2]])
  })

  it('a legacy row is not labelled "(+N sub)": its figures are not pooled yet', () => {
    const legacy = [snap('m', { ...NULLPOOL, pool_member_count: 3, required_relievers_count: 3, actual_reliever: 0 })]
    expect(lackingRelieverRows(legacy, new Map([['m', det('M')]]), 'default')[0].name).toBe('M')
  })

  it('the "(+N sub)" label is the STAMPED membership (pool_member_count − 1), not the live links', () => {
    const stamped = [snap('m', { pool_detachment_id: 'm', pool_member_count: 3, pool_week_peak_ds: 8, pool_on_duty: 0, pool_reg_ds: 8 })]
    expect(lackingRelieverRows(stamped, new Map([['m', det('M')]]), 'default')[0].name).toBe('M (+2 sub)')
    const alone = [snap('m', { pool_detachment_id: 'm', pool_member_count: 1, pool_week_peak_ds: 8, pool_on_duty: 0, pool_reg_ds: 8 })]
    expect(lackingRelieverRows(alone, new Map([['m', det('M')]]), 'default')[0].name).toBe('M')
  })
})
