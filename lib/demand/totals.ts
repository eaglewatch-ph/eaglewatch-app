import type { Cluster, ClusterRow, DemandSnapshotRow, DetachmentRef, SectionTotal } from './types'
import type { PoolAtom } from './pool-inputs'
import { combineAtoms } from './relievers'
import { readSnapshotAtom } from './snapshot-read'
import { buildPoolSplit, type PoolSplitPart } from './pool-split'

// Parse a reliever_ratio text ("4:1" / "5:1" / "6:1") into K. NULL when missing.
function parseK(ratio: string | null | undefined): number | null {
  if (!ratio) return null
  const left = ratio.split(':')[0]
  const k = Number(left)
  return Number.isFinite(k) && k > 0 ? k : null
}

type PooledOverrides = Pick<ClusterRow, 'pooled_into'
  | 'regular_ds_count' | 'regular_ns_count' | 'augment_ds_count' | 'augment_ns_count'
  | 'on_duty_count' | 'req_reg_gds' | 'gd_dow_reductions' | 'actual_reliever'
  | 'manpower_total' | 'lacking_or_dayoff' | 'required_relievers_count' | 'reliever_dow_reductions'
  | 'reliever_total' | 'lacking_relievers' | 'theoretical_mddbdo' | 'incoming_count' | 'mddbdo_k' | 'pool_split'>

// Subs of each stamped main, by main id, from the day's snapshot rows. Cached per day's map: one pass, not one per row.
const subsByMainCache = new WeakMap<Map<string, DemandSnapshotRow>, Map<string, DemandSnapshotRow[]>>()
function subSnapsByMain(snapshotsById: Map<string, DemandSnapshotRow>): Map<string, DemandSnapshotRow[]> {
  let idx = subsByMainCache.get(snapshotsById)
  if (!idx) {
    idx = new Map()
    for (const s of snapshotsById.values()) {
      if (s.pool_detachment_id == null || s.pool_detachment_id === s.detachment_id) continue
      const list = idx.get(s.pool_detachment_id)
      if (list) list.push(s); else idx.set(s.pool_detachment_id, [s])
    }
    subsByMainCache.set(snapshotsById, idx)
  }
  return idx
}

// Per-site split of the row's Reg DS/NS (issue #2606), for a row that holds at least one stamped pool with a sub. Each
// member's OWN regular_* columns; null (no split) when a name is unknown, a pool member row is missing, or the parts do not
// add up to the row's pooled total.
function poolSplitFor(
  atoms: PoolAtom[],
  detachmentsById: Map<string, DetachmentRef>,
  snapshotsById: Map<string, DemandSnapshotRow>,
  totalDs: number,
  totalNs: number,
): PoolSplitPart[] | null {
  const subsByMain = subSnapsByMain(snapshotsById)
  const parts: PoolSplitPart[] = []
  let hasSub = false
  for (const atom of atoms) {
    const mainSnap = snapshotsById.get(atom.mainId)
    const subs = mainSnap?.pool_detachment_id === atom.mainId ? subsByMain.get(atom.mainId) ?? [] : []
    // A stamped pool of more than one member must find every member row: a missing sub row would otherwise leave the
    // main carrying the whole pool total. With the stamped member list (EVERY live member, the set pool_member_count counts, #3418)
    // the main and every stamped sub row must be listed and the list must repeat no id (a count cannot tell a restamped foreign
    // sub from a member). pool_split_unknown is a cross-pool merge's mark (the list and the count stay as the day's pool counted them, but the figures can no longer be split per site): never a split. An EMPTY list ('{}') is never a split either (defensive: nothing writes one). A listed member with no row
    // reads as 0 posts and is not shown; the sum check below still hides the split when that member actually had posts.
    // A row without a list (written before it) keeps the count check.
    let listedMore = false
    if (mainSnap?.pool_detachment_id === atom.mainId) {
      if (mainSnap.pool_split_unknown) return null
      const ids = mainSnap.pool_member_ids
      if (ids) {
        const listed = new Set(ids)
        if (ids.length === 0 || listed.size !== ids.length || !listed.has(atom.mainId) || !subs.every((s) => listed.has(s.detachment_id))) return null
        listedMore = ids.length > 1
      } else if ((mainSnap.pool_member_count ?? 1) !== 1 + subs.length) return null
    }
    if (subs.length > 0 && mainSnap) {
      hasSub = true
      const members = [mainSnap, ...[...subs].sort((a, b) => (detachmentsById.get(a.detachment_id)?.name ?? '').localeCompare(detachmentsById.get(b.detachment_id)?.name ?? ''))]
      const poolParts: PoolSplitPart[] = []
      for (const m of members) {
        const name = detachmentsById.get(m.detachment_id)?.name
        if (!name) return null
        poolParts.push({ id: m.detachment_id, name, ds: m.regular_ds_count, ns: m.regular_ns_count })
      }
      // each pool must reconcile with its OWN stamped total, not only the cluster's (errors in two pools can offset)
      if (!buildPoolSplit(poolParts, atom.regDs, atom.regNs)) return null
      parts.push(...poolParts)
    } else {
      const name = detachmentsById.get(atom.mainId)?.name
      if (!name) return null
      // a list naming more than the main while no sub row survives (a merge dropped it): the pool total is the main's own posts only when its own row says so
      if (listedMore && mainSnap && (mainSnap.regular_ds_count !== atom.regDs || mainSnap.regular_ns_count !== atom.regNs)) return null
      parts.push({ id: atom.mainId, name, ds: atom.regDs, ns: atom.regNs })
    }
  }
  return hasSub ? buildPoolSplit(parts, totalDs, totalNs) : null
}

// Atoms before clusters (sub-detachments §4/§6.2). Each member row is read ONCE through readSnapshotAtom: a stamped
// main -> its pool columns, a legacy row -> the legacy columns, a stamped sub -> nothing (its figures sit on the
// main's row). The atoms are then combined with the §4 contract, so relievers are floored ONCE at the displayed unit.
function pooledOverrides(
  cluster: Cluster,
  sortedIds: string[],
  detachmentsById: Map<string, DetachmentRef>,
  snapshotsById: Map<string, DemandSnapshotRow>,
): PooledOverrides {
  const atoms: PoolAtom[] = []
  const subSnaps: DemandSnapshotRow[] = []
  let pooledInto: string | null = null
  for (const id of sortedIds) {
    const snap = snapshotsById.get(id)
    if (!snap) continue
    const read = readSnapshotAtom(snap, detachmentsById.get(id)?.reliever_ratio ?? null)
    if (read.kind === 'atom') atoms.push(read.atom)
    else { subSnaps.push(snap); pooledInto ??= read.mainId }
  }
  const f = combineAtoms(atoms, cluster.workRestRatio)
  // Only sub rows present (a sub's own expanded row, D11 / §8): it shows its OWN posts (exact per-detachment, from
  // its legacy columns) but no staff-derived figure — no D3 on-duty is stored for a sub, and the legacy-rule
  // on_duty_count would contradict D3 — so on duty, Lack/DO, cushion, reliever and MDDBDO cells stay blank.
  const noVerdict = atoms.length === 0
  if (noVerdict) {
    const sum = (pick: (r: DemandSnapshotRow) => number) => subSnaps.reduce((a, r) => a + pick(r), 0)
    const posts = {
      regular_ds_count: sum((r) => r.regular_ds_count), regular_ns_count: sum((r) => r.regular_ns_count),
      augment_ds_count: sum((r) => r.augment_ds_count), augment_ns_count: sum((r) => r.augment_ns_count),
    }
    return {
      ...posts,
      pooled_into: pooledInto,
      on_duty_count: null, lacking_or_dayoff: null, actual_reliever: null,
      req_reg_gds: posts.regular_ds_count + posts.regular_ns_count,
      gd_dow_reductions: 0,
      manpower_total: posts.regular_ds_count + posts.regular_ns_count + posts.augment_ds_count + posts.augment_ns_count,
      required_relievers_count: null, reliever_dow_reductions: null, reliever_total: null, lacking_relievers: null,
      theoretical_mddbdo: null, incoming_count: 0,
      // mddbdo_k stays unset: a sub's own row has no MDDBDO, so it keeps showing its live ratio.
    }
  }
  const regDs = atoms.reduce((a, x) => a + x.regDs, 0)
  const regNs = atoms.reduce((a, x) => a + x.regNs, 0)
  const split = poolSplitFor(atoms, detachmentsById, snapshotsById, regDs, regNs)
  return {
    pooled_into: null,
    ...(split ? { pool_split: split } : {}),
    regular_ds_count: regDs,
    regular_ns_count: regNs,
    augment_ds_count: atoms.reduce((a, x) => a + x.augDs, 0),
    augment_ns_count: atoms.reduce((a, x) => a + x.augNs, 0),
    on_duty_count: f.onDuty,
    req_reg_gds: f.neededTodayRegular,
    gd_dow_reductions: f.todayRed,
    actual_reliever: f.cushion,
    manpower_total: f.neededToday,
    lacking_or_dayoff: f.regularGap,
    required_relievers_count: f.regRelieverFrac,
    reliever_dow_reductions: f.redRelieverFrac,
    reliever_total: f.relieversNeeded,
    lacking_relievers: f.lackingRelievers,
    theoretical_mddbdo: f.mddbdo,
    incoming_count: f.incoming,
    mddbdo_k: f.k,
  }
}

export function aggregateClusterRow(
  cluster: Cluster,
  detachmentsById: Map<string, DetachmentRef>,
  snapshotsById: Map<string, DemandSnapshotRow>,
): ClusterRow {
  const sums = {
    actual_gds: 0, on_duty_count: 0, augment_count: 0, excess_resign: 0,
    req_reg_gds: 0, req_reliever_4_1: 0, req_reliever_6_1: 0,
    gd_dow_reductions: 0, actual_reliever: 0,
    status_int: 0, status_ojt: 0, status_trg: 0, status_201: 0,
    status_susp: 0, status_rtb: 0,
    status_sus_rtb: 0, status_sl: 0, status_el: 0, status_vl: 0,
    // New columns
    regular_ds_count: 0, regular_ns_count: 0,
    augment_ds_count: 0, augment_ns_count: 0,
    status_ptry_mtry: 0, status_awol: 0, status_other: 0,
    tag_pending_resignation: 0, tag_transfer_request: 0, tag_incomplete: 0,
    tag_expired_201_nbi: 0, tag_expired_201_police: 0,
    tag_expired_201_brgy: 0, tag_expired_201_combined: 0,
  }
  let mddbdo: number | null = null
  let topGuardId: string | null = null
  let topDays: number | null = null
  let grossPerCluster = 0

  // sort detachment ids alphabetically by name (for deterministic remarks pick
  // and for picking the cluster's "first" reliever_ratio)
  const sortedIds = [...cluster.detachmentIds].sort((a, b) => {
    const na = detachmentsById.get(a)?.name ?? ''
    const nb = detachmentsById.get(b)?.name ?? ''
    return na.localeCompare(nb)
  })
  let remarks: string | null = null
  const memberSnaps: DemandSnapshotRow[] = []

  for (const id of sortedIds) {
    const snap = snapshotsById.get(id)
    if (!snap) continue
    const det = detachmentsById.get(id)
    memberSnaps.push(snap)
    sums.actual_gds          += snap.actual_gds
    sums.on_duty_count       += snap.on_duty_count
    sums.augment_count       += snap.augment_count
    sums.excess_resign       += snap.excess_resign
    sums.req_reg_gds         += snap.req_reg_gds
    sums.req_reliever_4_1    += snap.req_reliever_4_1
    sums.req_reliever_6_1    += snap.req_reliever_6_1
    sums.gd_dow_reductions += snap.gd_dow_reductions
    sums.actual_reliever     += snap.actual_reliever
    sums.status_int          += snap.status_int
    sums.status_ojt          += snap.status_ojt
    sums.status_trg          += snap.status_trg
    sums.status_201          += snap.status_201
    sums.status_susp         += snap.status_susp
    sums.status_rtb          += snap.status_rtb
    sums.status_sus_rtb      += snap.status_sus_rtb
    sums.status_sl           += snap.status_sl
    sums.status_el           += snap.status_el
    sums.status_vl           += snap.status_vl
    sums.regular_ds_count    += snap.regular_ds_count
    sums.regular_ns_count    += snap.regular_ns_count
    sums.augment_ds_count    += snap.augment_ds_count
    sums.augment_ns_count    += snap.augment_ns_count
    sums.status_ptry_mtry    += snap.status_ptry_mtry
    sums.status_awol         += snap.status_awol
    sums.status_other        += snap.status_other
    sums.tag_pending_resignation += snap.tag_pending_resignation
    sums.tag_transfer_request    += snap.tag_transfer_request
    sums.tag_incomplete          += snap.tag_incomplete
    sums.tag_expired_201_nbi      += snap.tag_expired_201_nbi
    sums.tag_expired_201_police   += snap.tag_expired_201_police
    sums.tag_expired_201_brgy     += snap.tag_expired_201_brgy
    sums.tag_expired_201_combined += snap.tag_expired_201_combined

    if (snap.actual_mddbdo !== null && (mddbdo === null || snap.actual_mddbdo > mddbdo)) {
      mddbdo = snap.actual_mddbdo
    }
    if (snap.top_streak_days !== null && (topDays === null || snap.top_streak_days > topDays)) {
      topDays = snap.top_streak_days
      topGuardId = snap.top_streak_guard_id
    }

    if (remarks === null && snap.remarks) remarks = snap.remarks

    // Per-detachment Gross by its own ratio (legacy)
    const detRatio = det?.reliever_ratio ?? '6:1'
    const reqByRatio = detRatio === '4:1' ? snap.req_reliever_4_1
      : detRatio === '6:1' ? snap.req_reliever_6_1
      : snap.req_reg_gds / 5  // 5:1 fallback
    grossPerCluster += Math.max(0, reqByRatio - snap.actual_reliever)
  }

  // Legacy lacking columns (kept for any historical UI use)
  const lacking_4_1 = sums.req_reliever_4_1 - sums.actual_reliever
  const lacking_6_1 = sums.req_reliever_6_1 - sums.actual_reliever
  const pct_lacking_6_1 = sums.req_reliever_6_1 === 0 ? null : (lacking_6_1 / sums.req_reliever_6_1) * 100
  const net_req_reliever = grossPerCluster - sums.status_trg

  // ── New derived values for the revised chart ─────────────────────
  const manpower_total =
    sums.regular_ds_count + sums.regular_ns_count +
    sums.augment_ds_count + sums.augment_ns_count
  // Signed: negative = lacking; positive = guards with day-off cushion.
  const lacking_or_dayoff =
    sums.on_duty_count - (sums.regular_ds_count + sums.regular_ns_count)
  // "Guards on Day-off" / "Actual Relievers" per the spec — the cluster-level
  // signed cushion floored at 0. Differs from `sums.actual_reliever` (sum of
  // per-detachment positive cushions) for clusters where some detachments are
  // over-staffed and others under-staffed: the spec wants those to net out.
  const gds_on_day_off = Math.max(0, lacking_or_dayoff)
  // Reliever derivations use the cluster's chosen Work-Rest Ratio (first
  // detachment's reliever_ratio in alphabetical order).
  const k = parseK(cluster.workRestRatio)
  const required_relievers_count = k ? sums.req_reg_gds / k : null
  const reliever_dow_reductions = k ? sums.gd_dow_reductions / k : null
  const reliever_total =
    required_relievers_count !== null && reliever_dow_reductions !== null
      ? Math.max(0, Math.floor(required_relievers_count - reliever_dow_reductions))
      : null
  const lacking_relievers = reliever_total !== null
    ? Math.max(0, reliever_total - gds_on_day_off)
    : null
  // Theoretical MDDBDO at cluster level: R / (A + W/K), where A = "Actual
  // Relievers" = gds_on_day_off (signed cluster cushion).
  const theoretical_mddbdo = (() => {
    if (!k) return null
    const denom = gds_on_day_off + sums.gd_dow_reductions / k
    if (denom <= 0) return null
    return sums.req_reg_gds / denom
  })()

  // Every present row written before launch (pool_detachment_id NULL) -> the code above, unchanged. Otherwise the
  // pooled figures replace the per-row legacy sums; status / tag sums, streaks, remarks and the legacy-only columns
  // above (lacking_4_1, lacking_6_1, pct_lacking_6_1, gross/net) keep reading ALL member rows.
  const pooled = memberSnaps.some((s) => s.pool_detachment_id != null)
    ? pooledOverrides(cluster, sortedIds, detachmentsById, snapshotsById)
    : null

  const pending_out_total =
    sums.status_int + sums.status_ojt +
    sums.status_sl + sums.status_el + sums.status_vl +
    sums.status_201 + sums.status_trg + sums.status_ptry_mtry +
    sums.status_rtb + sums.status_susp + sums.status_awol +
    sums.status_other

  const tag_expired_201_files =
    sums.tag_expired_201_nbi + sums.tag_expired_201_police +
    sums.tag_expired_201_brgy + sums.tag_expired_201_combined
  const tags_total =
    sums.tag_pending_resignation + sums.tag_transfer_request +
    sums.tag_incomplete + tag_expired_201_files

  return {
    cluster,
    ...sums,
    actual_mddbdo: mddbdo,
    top_streak_guard_id: topGuardId,
    top_streak_days: topDays,
    remarks,
    lacking_4_1,
    lacking_6_1,
    pct_lacking_6_1,
    gross_req_reliever: grossPerCluster,
    net_req_reliever,
    // New fields
    required_relievers_count,
    theoretical_mddbdo,
    manpower_total,
    lacking_or_dayoff,
    reliever_dow_reductions,
    reliever_total,
    lacking_relievers,
    pending_out_total,
    tag_expired_201_files,
    tags_total,
    incoming_count: 0,
    pooled_into: null,
    ...pooled,
  }
}

export function sectionTotals(allRows: ClusterRow[]): SectionTotal {
  // A sub's own row (pooled_into set) is a display-only breakdown: its staff sits in its main's pool, so it never
  // feeds a section or grand total.
  const rows = allRows.filter((r) => !r.pooled_into)
  const sum = (k: keyof ClusterRow) =>
    rows.reduce((a, r) => a + (typeof r[k] === 'number' ? (r[k] as number) : 0), 0)
  const totalReq6 = sum('req_reliever_6_1')
  const totalLack6 = sum('lacking_6_1')
  const tag_expired_201_files = sum('tag_expired_201_files')
  // MDDBDO averaged across rows that have a value (skip nulls — null means
  // ratio missing or denominator zero, neither contributes meaningfully).
  const mddbdoVals = rows
    .map((r) => r.theoretical_mddbdo)
    .filter((v): v is number => v !== null && Number.isFinite(v))
  const theoretical_mddbdo = mddbdoVals.length === 0
    ? null
    : mddbdoVals.reduce((a, v) => a + v, 0) / mddbdoVals.length
  return {
    actual_gds: sum('actual_gds'),
    on_duty_count: sum('on_duty_count'),
    augment_count: sum('augment_count'),
    excess_resign: sum('excess_resign'),
    req_reg_gds: sum('req_reg_gds'),
    req_reliever_4_1: sum('req_reliever_4_1'),
    req_reliever_6_1: totalReq6,
    gd_dow_reductions: sum('gd_dow_reductions'),
    actual_reliever: sum('actual_reliever'),
    status_int: sum('status_int'),
    status_ojt: sum('status_ojt'),
    status_trg: sum('status_trg'),
    status_201: sum('status_201'),
    status_susp: sum('status_susp'),
    status_rtb: sum('status_rtb'),
    status_sus_rtb: sum('status_sus_rtb'),
    status_sl: sum('status_sl'),
    status_el: sum('status_el'),
    status_vl: sum('status_vl'),
    lacking_4_1: sum('lacking_4_1'),
    lacking_6_1: totalLack6,
    pct_lacking_6_1: totalReq6 === 0 ? null : (totalLack6 / totalReq6) * 100,
    gross_req_reliever: sum('gross_req_reliever'),
    net_req_reliever: sum('net_req_reliever'),
    // New columns
    regular_ds_count: sum('regular_ds_count'),
    regular_ns_count: sum('regular_ns_count'),
    augment_ds_count: sum('augment_ds_count'),
    augment_ns_count: sum('augment_ns_count'),
    status_ptry_mtry: sum('status_ptry_mtry'),
    status_awol: sum('status_awol'),
    status_other: sum('status_other'),
    tag_pending_resignation: sum('tag_pending_resignation'),
    tag_transfer_request: sum('tag_transfer_request'),
    tag_incomplete: sum('tag_incomplete'),
    tag_expired_201_nbi: sum('tag_expired_201_nbi'),
    tag_expired_201_police: sum('tag_expired_201_police'),
    tag_expired_201_brgy: sum('tag_expired_201_brgy'),
    tag_expired_201_combined: sum('tag_expired_201_combined'),
    manpower_total: sum('manpower_total'),
    pending_out_total: sum('pending_out_total'),
    tags_total: sum('tags_total'),
    tag_expired_201_files,
    incoming_count: sum('incoming_count'),
    lacking_or_dayoff: sum('lacking_or_dayoff'),
    // New: Reliever group totals (sums) + MDDBDO average.
    required_relievers_count: sum('required_relievers_count'),
    reliever_dow_reductions: sum('reliever_dow_reductions'),
    reliever_total: sum('reliever_total'),
    lacking_relievers: sum('lacking_relievers'),
    theoretical_mddbdo,
  }
}
