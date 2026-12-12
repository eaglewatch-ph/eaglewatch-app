// Typed demand_snapshots row factory for the snapshot-reader and Demand-chart tests. Every column is spelled
// out (no `as any`): the pool columns default to NULL (a LEGACY row, written before the sub-detachments launch).
import type { DemandSnapshotRow } from '../types'
import type { SnapshotPoolColumns } from '../snapshot-read'

export const NO_POOL: SnapshotPoolColumns = {
  pool_detachment_id: null, pool_on_duty: null, pool_incoming: null,
  pool_reg_ds: null, pool_reg_ns: null, pool_aug_ds: null, pool_aug_ns: null,
  pool_week_peak_ds: null, pool_week_peak_ns: null, pool_week_red: null, pool_today_red: null,
  pool_k: null, pool_reliever_demand_frac: null, pool_member_count: null,
}

export function snapRow(detachment_id: string, over: Partial<DemandSnapshotRow> = {}): DemandSnapshotRow {
  return {
    detachment_id, snapshot_date: '2026-10-12',
    actual_gds: 0, on_duty_count: 0, augment_count: 0, excess_resign: 0,
    req_reg_gds: 0, req_reliever_4_1: 0, req_reliever_6_1: 0, gd_dow_reductions: 0, actual_reliever: 0,
    actual_mddbdo: null, top_streak_guard_id: null, top_streak_days: null,
    status_int: 0, status_ojt: 0, status_trg: 0, status_201: 0, status_susp: 0, status_rtb: 0, status_sus_rtb: 0,
    status_sl: 0, status_el: 0, status_vl: 0, remarks: null,
    regular_ds_count: 0, regular_ns_count: 0, augment_ds_count: 0, augment_ns_count: 0,
    required_relievers_count: null, theoretical_mddbdo: null,
    status_ptry_mtry: 0, status_awol: 0, status_other: 0,
    tag_pending_resignation: 0, tag_transfer_request: 0, tag_incomplete: 0,
    tag_expired_201_nbi: 0, tag_expired_201_police: 0, tag_expired_201_brgy: 0, tag_expired_201_combined: 0,
    ...NO_POOL,
    ...over,
  }
}
