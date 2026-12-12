// An all-legacy day (every pool_* column NULL): a 3-store cluster with mixed ratios, remarks and streaks, plus a
// singleton with no ratio-less quirks. totals-pooled.test.ts compares aggregateClusterRow's output on it against
// legacy-cluster-row.golden.json, captured from aggregateClusterRow BEFORE the pooled path existed.
import type { Cluster, DemandSnapshotRow, DetachmentRef } from '../types'
import { snapRow } from './snapshot-row-factory'

const det = (id: string, name: string, ratio: DetachmentRef['reliever_ratio']): DetachmentRef =>
  ({ id, name, area: 'NCR', reliever_ratio: ratio, client_id: 'c1', client_name: 'Acme' })

export const LEGACY_DETS: DetachmentRef[] = [det('a', 'Alpha', '6:1'), det('b', 'Bravo', '4:1'), det('c', 'Charlie', '5:1'), det('z', 'Zulu', '6:1')]
export const LEGACY_BY_ID = new Map(LEGACY_DETS.map((d) => [d.id, d]))

export const LEGACY_CLUSTER: Cluster = {
  key: 'sa:s1:NCR', detachmentIds: ['c', 'a', 'b'], label: 'Alpha / Bravo / Charlie', area: 'NCR',
  saEmployeeId: 's1', clientNames: ['Acme'], workRestRatio: '6:1',
}
export const LEGACY_SINGLE: Cluster = {
  key: 'det:z', detachmentIds: ['z'], label: 'Zulu', area: 'NCR', saEmployeeId: null, clientNames: ['Acme'], workRestRatio: '6:1',
}

export const LEGACY_SNAPS: DemandSnapshotRow[] = [
  snapRow('a', {
    actual_gds: 9, on_duty_count: 8, augment_count: 1, excess_resign: 0, req_reg_gds: 6, req_reliever_4_1: 2, req_reliever_6_1: 1,
    gd_dow_reductions: 1, actual_reliever: 2, actual_mddbdo: 3.5, top_streak_guard_id: 'g1', top_streak_days: 9,
    status_int: 1, status_trg: 1, status_awol: 1, remarks: 'Alpha remark',
    regular_ds_count: 4, regular_ns_count: 2, augment_ds_count: 1, augment_ns_count: 0,
    tag_pending_resignation: 1, tag_expired_201_nbi: 2,
  }),
  snapRow('b', {
    actual_gds: 5, on_duty_count: 3, augment_count: 0, excess_resign: 1, req_reg_gds: 4, req_reliever_4_1: 1, req_reliever_6_1: 1,
    gd_dow_reductions: 0, actual_reliever: 0, actual_mddbdo: 5, top_streak_guard_id: 'g2', top_streak_days: 14,
    status_ojt: 2, status_sl: 1, status_rtb: 1, remarks: 'Bravo remark',
    regular_ds_count: 3, regular_ns_count: 1, augment_ds_count: 0, augment_ns_count: 0,
    tag_transfer_request: 1, tag_expired_201_police: 1,
  }),
  snapRow('c', {
    actual_gds: 6, on_duty_count: 7, augment_count: 2, excess_resign: 0, req_reg_gds: 5, req_reliever_4_1: 1, req_reliever_6_1: 1,
    gd_dow_reductions: 2, actual_reliever: 2, status_susp: 1, status_vl: 2, status_201: 1,
    regular_ds_count: 3, regular_ns_count: 2, augment_ds_count: 1, augment_ns_count: 1,
    tag_incomplete: 2, tag_expired_201_brgy: 1, tag_expired_201_combined: 1,
  }),
  snapRow('z', {
    actual_gds: 3, on_duty_count: 3, req_reg_gds: 3, req_reliever_6_1: 1, gd_dow_reductions: 0, actual_reliever: 0,
    regular_ds_count: 2, regular_ns_count: 1, status_ptry_mtry: 1, status_other: 1,
  }),
]
export const LEGACY_SNAPS_BY_ID = new Map(LEGACY_SNAPS.map((s) => [s.detachment_id, s]))
