// The ONE reader of a demand_snapshots row's figures (sub-detachments, spec §4/§5.1/§9).
//   • stamped MAIN row  (pool_detachment_id = detachment_id) → an atom from the pool_* columns
//   • stamped SUB row   (pool_detachment_id = another id)    → a `pooled` marker; a sub carries no figures of its own
//   • LEGACY row        (pool_detachment_id NULL, written before launch) → an atom from the legacy columns, built so
//     the §4 formula reproduces the legacy demand (req_reg/K − reductions/K). Never NULL / NaN / blank.
// Consumers: the admin Demand chart (lib/demand/totals.ts) and the decision-support / dashboard readers (Tasks 11, 13).
import type { PoolAtom } from './pool-inputs'
import { parseRelieverRatio } from './relievers'

export const SNAPSHOT_POOL_SELECT = 'pool_detachment_id, pool_on_duty, pool_incoming, pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns, pool_week_peak_ds, pool_week_peak_ns, pool_week_red, pool_today_red, pool_k, pool_reliever_demand_frac, pool_member_count'

export type SnapshotPoolColumns = {
  pool_detachment_id: string | null
  pool_on_duty: number | null
  pool_incoming: number | null
  pool_reg_ds: number | null
  pool_reg_ns: number | null
  pool_aug_ds: number | null
  pool_aug_ns: number | null
  pool_week_peak_ds: number | null
  pool_week_peak_ns: number | null
  pool_week_red: number | null
  pool_today_red: number | null
  pool_k: number | string | null            // numeric: PostgREST may deliver it as a string
  pool_reliever_demand_frac: number | string | null
  pool_member_count: number | null
}

export type SnapshotLegacyColumns = {
  on_duty_count: number
  regular_ds_count: number
  regular_ns_count: number
  augment_ds_count: number
  augment_ns_count: number
  gd_dow_reductions: number
}

export type SnapshotRead =
  | { kind: 'atom'; stamped: boolean; atom: PoolAtom }
  | { kind: 'pooled'; mainId: string }

export function readSnapshotAtom(
  row: { detachment_id: string } & SnapshotPoolColumns & SnapshotLegacyColumns,
  legacyRatio: string | null,
): SnapshotRead {
  // `!= null`: a row read without the pool columns (undefined) is a legacy row, never a stamped one
  if (row.pool_detachment_id != null) {
    if (row.pool_detachment_id !== row.detachment_id) return { kind: 'pooled', mainId: row.pool_detachment_id }
    // numeric arrives as a string from PostgREST ("4"); the SQL only stamps a positive integer or NULL
    const kNum = row.pool_k === null ? null : Number(row.pool_k)
    const k = kNum !== null && Number.isFinite(kNum) && kNum > 0 ? kNum : null
    return {
      kind: 'atom', stamped: true,
      atom: {
        mainId: row.detachment_id, memberIds: [row.detachment_id],
        relieverRatio: k ? `${k}:1` : null, k,
        regDs: row.pool_reg_ds ?? 0, regNs: row.pool_reg_ns ?? 0, augDs: row.pool_aug_ds ?? 0, augNs: row.pool_aug_ns ?? 0,
        weekPeakDs: row.pool_week_peak_ds ?? 0, weekPeakNs: row.pool_week_peak_ns ?? 0,
        weekRedDs: row.pool_week_red ?? 0, weekRedNs: 0, weekRed: row.pool_week_red ?? 0,
        todayRedDs: row.pool_today_red ?? 0, todayRedNs: 0,
        onDuty: row.pool_on_duty ?? 0, incoming: row.pool_incoming ?? 0,
      },
    }
  }
  return {
    kind: 'atom', stamped: false,
    atom: {
      mainId: row.detachment_id, memberIds: [row.detachment_id],
      relieverRatio: legacyRatio, k: parseRelieverRatio(legacyRatio),
      regDs: row.regular_ds_count, regNs: row.regular_ns_count, augDs: row.augment_ds_count, augNs: row.augment_ns_count,
      weekPeakDs: row.regular_ds_count, weekPeakNs: row.regular_ns_count,
      weekRedDs: row.gd_dow_reductions, weekRedNs: 0, weekRed: row.gd_dow_reductions,
      todayRedDs: row.gd_dow_reductions, todayRedNs: 0,
      onDuty: row.on_duty_count, incoming: 0,
    },
  }
}
