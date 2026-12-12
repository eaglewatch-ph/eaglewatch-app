import type { SnapshotPoolColumns } from './snapshot-read'
import type { PoolSplitPart } from './pool-split'

export type DetachmentRef = {
  id: string
  name: string
  area: 'NCR' | 'Luzon' | 'Visayas' | 'Mindanao'
  reliever_ratio: '4:1' | '5:1' | '6:1'
  client_id?: string | null
  client_name?: string | null
}

export type SupervisorAssignment = {
  detachment_id: string
  employee_id: string
  employee_type: 'sa' | 'supervisor'
  position: string | null
}

// Mirrors public.demand_snapshots. Columns are ordered to match the table
// definition; legacy fields kept for any code still reading them, new
// fields tail the list.
// The pool_* columns are stamped by compute_demand_snapshot (sub-detachments); NULL on rows written before launch.
export type DemandSnapshotRow = SnapshotPoolColumns & {
  detachment_id: string
  snapshot_date: string
  // Every live member of the pool (set on a main row; NULL on a sub row and on rows written before the column): the set pool_member_count counts (#3418).
  // Only the demand chart reads it (it selects every column); optional so a read made before the column exists falls back to the count check.
  pool_member_ids?: string[] | null
  // True on a pool main row a cross-pool merge involved: the figures can no longer be split per site, so the readers show no split. Same reader as pool_member_ids (never in SNAPSHOT_POOL_SELECT, R1-S1).
  pool_split_unknown?: boolean
  // Legacy headcount aggregates (still populated by the RPC)
  actual_gds: number
  on_duty_count: number
  augment_count: number
  excess_resign: number
  req_reg_gds: number
  req_reliever_4_1: number
  req_reliever_6_1: number
  gd_dow_reductions: number
  actual_reliever: number
  // Legacy streak-based MDDBDO (still computed; hidden in the new chart UI)
  actual_mddbdo: number | null
  top_streak_guard_id: string | null
  top_streak_days: number | null
  // Legacy + current status buckets
  status_int: number
  status_ojt: number
  status_trg: number
  status_201: number
  status_susp: number
  status_rtb: number       // Now means under_investigation (was 'reserve')
  status_sus_rtb: number   // Legacy (suspended OR reserve) — kept for old readers
  status_sl: number
  status_el: number
  status_vl: number
  remarks: string | null
  // ── New columns (Demand Chart revision 2026-05-05) ─────────────
  regular_ds_count: number
  regular_ns_count: number
  augment_ds_count: number
  augment_ns_count: number
  required_relievers_count: number | null
  theoretical_mddbdo: number | null
  status_ptry_mtry: number
  status_awol: number
  status_other: number
  tag_pending_resignation: number
  tag_transfer_request: number
  tag_incomplete: number
  tag_expired_201_nbi: number
  tag_expired_201_police: number
  tag_expired_201_brgy: number
  tag_expired_201_combined: number
}

export type Cluster = {
  key: string                       // SA id, or DC id, or detachment id (alone case)
  detachmentIds: string[]
  label: string                     // "Abiva / Hiyas"
  area: 'NCR' | 'Luzon' | 'Visayas' | 'Mindanao'
  saEmployeeId: string | null       // null if cluster falls back to DC or standalone
  clientNames: string[]              // unique client names of cluster members
  // Reliever ratio of the cluster's first detachment, used as the displayed
  // Work-Rest Ratio in the Demand Chart. When members disagree, the first
  // sets the chart label and the others fall back to it for derived
  // calculations — Cluster_first_match wins. (Picked first because clusters
  // are sorted by area/city and the first member's ratio is most often
  // the canonical SA-area ratio.)
  workRestRatio: '4:1' | '5:1' | '6:1' | null
}

export type ClusterRow = {
  cluster: Cluster
  // Headcount aggregates
  actual_gds: number
  on_duty_count: number | null
  augment_count: number
  excess_resign: number
  req_reg_gds: number
  req_reliever_4_1: number
  req_reliever_6_1: number
  gd_dow_reductions: number
  actual_reliever: number | null
  actual_mddbdo: number | null
  top_streak_guard_id: string | null
  top_streak_days: number | null
  // Legacy + current status buckets
  status_int: number
  status_ojt: number
  status_trg: number
  status_201: number
  status_susp: number
  status_rtb: number
  status_sus_rtb: number
  status_sl: number
  status_el: number
  status_vl: number
  remarks: string | null
  // Legacy derived (still computed for any historical UI)
  lacking_4_1: number
  lacking_6_1: number
  pct_lacking_6_1: number | null
  gross_req_reliever: number
  net_req_reliever: number
  // ── New columns ────────────────────────────────────────────────
  regular_ds_count: number
  regular_ns_count: number
  augment_ds_count: number
  augment_ns_count: number
  required_relievers_count: number | null
  theoretical_mddbdo: number | null
  status_ptry_mtry: number
  status_awol: number
  status_other: number
  tag_pending_resignation: number
  tag_transfer_request: number
  tag_incomplete: number
  tag_expired_201_nbi: number
  tag_expired_201_police: number
  tag_expired_201_brgy: number
  tag_expired_201_combined: number
  // Derived (computed in aggregator):
  manpower_total: number              // regular_ds + regular_ns + augment_ds + augment_ns
  lacking_or_dayoff: number | null           // on_duty_count - (regular_ds + regular_ns), signed
  reliever_dow_reductions: number | null  // gd_dow_reductions / K
  reliever_total: number | null              // floor(required_relievers_count - reliever_dow_reductions)
  lacking_relievers: number | null           // max(0, reliever_total - actual_reliever)
  pending_out_total: number            // sum of all PENDING OUT sub-buckets
  tags_total: number                   // sum of all 4 tag columns
  tag_expired_201_files: number        // tag_expired_201_nbi + police + brgy + combined
  // Set (main id) on a SUB's own expanded row: its staff-derived cells (on duty, Lack/DO, cushion, reliever, MDDBDO)
  // are null — the figures sit on the main's row — while its own posts (Reg/Aug DS/NS) are exact per-detachment.
  pooled_into: string | null
  incoming_count: number               // issued_assignment_order headcount of the pool(s); 0 on a legacy row
  // The K this row's MDDBDO was computed with: a stamped pool's own K (a single atom), or the cluster ratio (several atoms).
  // UNDEFINED on a legacy row, which keeps judging against the live cluster ratio (lib/demand/row-mddbdo.ts).
  mddbdo_k?: number | null
  // Per-site authorized Reg DS/NS of a pooled row (main + its subs), set only when it adds up to regular_ds/ns_count above.
  pool_split?: PoolSplitPart[]
  // Per-member breakdown for multi-detachment (supervisor) clusters. Each entry
  // is itself a ClusterRow built from a single-detachment cluster, so it renders
  // with the same columns. Undefined/empty for singleton clusters (nothing to
  // expand). Populated server-side in the demand page.
  memberRows?: ClusterRow[]
}

export type SectionTotal = {
  // Headcount
  actual_gds: number
  on_duty_count: number
  augment_count: number
  excess_resign: number
  req_reg_gds: number
  req_reliever_4_1: number
  req_reliever_6_1: number
  gd_dow_reductions: number
  actual_reliever: number
  // Statuses
  status_int: number
  status_ojt: number
  status_trg: number
  status_201: number
  status_susp: number
  status_rtb: number
  status_sus_rtb: number
  status_sl: number
  status_el: number
  status_vl: number
  // Legacy derived
  lacking_4_1: number
  lacking_6_1: number
  pct_lacking_6_1: number | null
  gross_req_reliever: number
  net_req_reliever: number
  // New columns
  regular_ds_count: number
  regular_ns_count: number
  augment_ds_count: number
  augment_ns_count: number
  status_ptry_mtry: number
  status_awol: number
  status_other: number
  tag_pending_resignation: number
  tag_transfer_request: number
  tag_incomplete: number
  tag_expired_201_nbi: number
  tag_expired_201_police: number
  tag_expired_201_brgy: number
  tag_expired_201_combined: number
  manpower_total: number
  pending_out_total: number
  tags_total: number
  tag_expired_201_files: number
  incoming_count: number
  lacking_or_dayoff: number           // Σ of the rows' signed Lack/DO (pooled rows: on duty − neededToday)
  // Section/grand-total derivations for the Reliever group + MDDBDO column.
  // `required_relievers_count`, `reliever_dow_reductions`, `reliever_total`
  // and `lacking_relievers` are summed across cluster rows. `theoretical_mddbdo`
  // is the section *average* (excluding null rows) — the user-facing label is
  // "average MDDBDO across the section", since summing a ratio metric isn't
  // meaningful.
  required_relievers_count: number
  reliever_dow_reductions: number
  reliever_total: number
  lacking_relievers: number
  theoretical_mddbdo: number | null
}
