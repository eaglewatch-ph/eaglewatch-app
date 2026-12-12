// Per-detachment reliever / day-off-cushion / MDDBDO math.
//
// PURE module — no react/next/supabase/DB imports. Task 8 batches the fetch
// (employees on-duty counts, idof_entries, detachments.reliever_ratio) and
// calls these helpers per detachment. Augmentation is derived from IDOF
// temporary lines (post_type='temporary'), not a separate overlay table.
//
// This MIRRORS EXACTLY the live "Manpower Roster Computation Table" math in
// `app/dashboard/supervisors-portal/roster/page.tsx` (~lines 575–778) +
// `ManpowerMatrix.tsx` (~lines 188–207), cross-checked against the snapshot
// path in `lib/demand/totals.ts` (~lines 94–138). Where my task spec and the
// roster disagreed, the ROSTER wins — deviations are documented inline.
//
// Key correctness notes (see roster line refs):
//   • The weekly aggregation keeps `increase` and `decrease` IDOF rows in
//     SEPARATE buckets (guardNo vs reduction) — it does NOT net them like
//     `authorizedGdsForDate` does. (roster page.tsx:632–638). We replicate
//     that, NOT duty-utils.authorizedGdsForDate.
//   • Required Regular per shift is the PEAK (max) DOW count across the week
//     (page.tsx:677–678). Reductions are SUMS across the week (page.tsx:679–680).
//   • Relievers are floored ONCE after the fractional division (page.tsx:692,
//     totals.ts:124–127). Because Σ(floor) ≠ floor(Σ), this helper ALSO exposes
//     the fractional `regRelieverTotal` / `redRelieverTotal` so a caller (Task 8)
//     summing across detachments can floor once and match the roster aggregate.
//   • Augmentation enters `requiredRegularManpower` + the day-off cushion, but
//     NEVER the reliever math (R is augment-free). Augmentation *reductions*
//     (`reduction_ds/ns_count`) are display-only in the roster → ignored here.

import type { IdofEntry } from '@/types/master-lists'
import type { PoolAtom } from './pool-inputs'

// ── Ratio parsing — mirrors roster parseRegularPart (page.tsx:30) and
//    totals.ts:parseK. Returns the numeric K from "4:1"/"5:1"/"6:1"; null when
//    missing/invalid. (parseRegularPart falls back to 1; we surface null so the
//    caller/MDDBDO can treat "no ratio" distinctly — see combineAtoms.)
export function parseRelieverRatio(ratio: string | null | undefined): number | null {
  if (!ratio) return null
  const m = String(ratio).match(/^\s*(\d+)\s*:/)
  const n = m ? parseInt(m[1], 10) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

// ── DOW column keys (Sun..Sat), matching duty-utils.ts:44–45 and the IDOF
//    schema (types/master-lists.ts). Kept local so this module drags no deps.
const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

// JS getUTCDay() at noon UTC → DOW that is stable across timezones (CLAUDE.md
// invariant #5; same anchor the roster uses, page.tsx:177).
function dowIndex(dateStr: string): number {
  return new Date(dateStr + 'T12:00:00Z').getUTCDay()
}

// Minimal shape of an IDOF row this module reads. A real `IdofEntry` satisfies
// it; tests can pass partials. `request_type` + `post_type` + the 14 DS/NS DOW
// columns + the validity window are all we touch.
export type IdofRowLike = Partial<Pick<IdofEntry,
  | 'request_type' | 'post_type'
  | 'sun_ds_count' | 'mon_ds_count' | 'tue_ds_count' | 'wed_ds_count' | 'thu_ds_count' | 'fri_ds_count' | 'sat_ds_count'
  | 'sun_ns_count' | 'mon_ns_count' | 'tue_ns_count' | 'wed_ns_count' | 'thu_ns_count' | 'fri_ns_count' | 'sat_ns_count'
>> & {
  // Validity window — both nullable for the helper's purposes (an IdofEntry has
  // a non-null start_date, but Task 8 / tests may pass partial rows).
  start_date?: string | null
  end_date?: string | null
}

export type RelieverWeek = {
  requiredRegularDs: number   // PEAK DS authorized across the week (regular permanent posts)
  requiredRegularNs: number   // PEAK NS authorized across the week
  reductionDs: number         // SUM of day-off (decrease) reductions DS across the week
  reductionNs: number         // SUM of day-off reductions NS across the week
  todayReductionDs: number    // today's DOW reduction DS  (feeds MDDBDO W)
  todayReductionNs: number    // today's DOW reduction NS
}

/**
 * Derive a single detachment's weekly reliever inputs from its raw IDOF rows.
 * Mirrors EXACTLY the roster's `perDetWeek` build (page.tsx:607–689):
 *   1. Scope rows to `today` ONCE: keep rows where start_date <= today <= end_date
 *      (page.tsx:623–624). Read ALL 7 DOW columns off the survivors — do NOT
 *      re-scope each weekday column by its own calendar date.
 *   2. Keep `increase` rows in the guardNo bucket, `decrease` rows in the
 *      reduction bucket (page.tsx:632–638). NO netting.
 *   3. requiredRegular{Ds,Ns} = MAX over the 7 days of the guardNo bucket
 *      (page.tsx:677–678). reduction{Ds,Ns} = SUM over the 7 days of the
 *      reduction bucket (page.tsx:679–680).
 *   4. todayReduction{Ds,Ns} = the reduction bucket on today's DOW only
 *      (page.tsx:727–729; feeds MDDBDO's W).
 *
 * Filters `post_type === 'permanent'` (the roster does this at the query,
 * page.tsx:246 — Task 8 may pass unfiltered rows).
 */
export function aggregateRelieverWeek(idofRows: IdofRowLike[], today: string): RelieverWeek {
  // Per-day buckets, indexed 0=Sun..6=Sat (matching the DOW key arrays).
  const guardNoDs = [0, 0, 0, 0, 0, 0, 0]
  const guardNoNs = [0, 0, 0, 0, 0, 0, 0]
  const reductionDs = [0, 0, 0, 0, 0, 0, 0]
  const reductionNs = [0, 0, 0, 0, 0, 0, 0]

  for (const r of idofRows) {
    if (r.post_type !== 'permanent') continue
    if (r.start_date && today < r.start_date) continue
    if (r.end_date && today > r.end_date) continue
    const row = r as unknown as Record<string, number | null | undefined>
    for (let i = 0; i < 7; i++) {
      const ds = Number(row[DS_DOW_KEYS[i]] ?? 0)
      const ns = Number(row[NS_DOW_KEYS[i]] ?? 0)
      if (ds === 0 && ns === 0) continue
      if (r.request_type === 'increase') {
        guardNoDs[i] += ds
        guardNoNs[i] += ns
      } else if (r.request_type === 'decrease') {
        reductionDs[i] += ds
        reductionNs[i] += ns
      }
    }
  }

  const todayIdx = dowIndex(today)
  return {
    requiredRegularDs: guardNoDs.reduce((m, v) => Math.max(m, v), 0),
    requiredRegularNs: guardNoNs.reduce((m, v) => Math.max(m, v), 0),
    reductionDs: reductionDs.reduce((a, v) => a + v, 0),
    reductionNs: reductionNs.reduce((a, v) => a + v, 0),
    todayReductionDs: reductionDs[todayIdx],
    todayReductionNs: reductionNs[todayIdx],
  }
}

export type RelieverStatus = 'LACKING' | 'COMPLETE' | 'EXCESS'
export type MddbdoState = 'compliant' | 'warning' | 'noncompliant' | 'undefined'

// ── §4 contract (spec docs/superpowers/specs/2026-10-09-sub-detachments-design.md §4) ─────────────────────
/** Floors fractional reliever demand. +1e-9 because Σ(n/6) in binary floating point can land just under an
 *  integer (six 1-post detachments at 6:1 sum to 0.9999999999999999); SQL numeric is exact. */
export function floorDemand(x: number): number {
  return Math.floor(x + 1e-9)
}

export type PoolFigures = {
  k: number | null
  onDuty: number
  incoming: number
  neededTodayRegular: number   // Σ_S max(0, permS)
  augToday: number             // Σ_S max(0, permS+tempS) − neededTodayRegular (signed)
  neededToday: number          // Σ_S max(0, permS+tempS)
  regularGap: number           // onDuty − neededToday (<0 lacking guards, >0 cushion)
  cushion: number              // max(0, regularGap)
  regRelieverFrac: number      // (weekPeakDs+weekPeakNs)/K, summed per atom at its own K
  redRelieverFrac: number      // weekRed/K, summed per atom
  relieverDemandFrac: number   // reg − red
  relieversNeeded: number      // max(0, floorDemand(relieverDemandFrac)) — floored ONCE
  lackingRelievers: number     // max(0, relieversNeeded − cushion)
  status: RelieverStatus
  requiredRegularWeek: number  // R = Σ (weekPeakDs+weekPeakNs) — MDDBDO numerator
  todayRed: number             // W = Σ today's permanent decreases
  mddbdo: number | null
  mddbdoState: MddbdoState
}

function atomRegFrac(a: PoolAtom): number {
  return a.k ? (a.weekPeakDs + a.weekPeakNs) / a.k : 0
}
function atomRedFrac(a: PoolAtom): number {
  return a.k ? a.weekRed / a.k : 0
}

/** The displayed unit (one pool, a cluster, an SA scope, a client): sum each atom's fractional demand at its
 *  own main's K, sum the other inputs, floor ONCE. `mddbdoRatio` is the MDDBDO K of a multi-atom row
 *  (the cluster ratio, lib/demand/grouping.ts) — a single atom always uses its own K. */
export function combineAtoms(atoms: readonly PoolAtom[], mddbdoRatio: string | null): PoolFigures {
  let onDuty = 0, incoming = 0, neededTodayRegular = 0, augToday = 0
  let regRelieverFrac = 0, redRelieverFrac = 0, requiredRegularWeek = 0, todayRed = 0
  for (const a of atoms) {
    onDuty += a.onDuty
    incoming += a.incoming
    neededTodayRegular += a.regDs + a.regNs
    augToday += a.augDs + a.augNs
    regRelieverFrac += atomRegFrac(a)
    redRelieverFrac += atomRedFrac(a)
    requiredRegularWeek += a.weekPeakDs + a.weekPeakNs
    todayRed += a.todayRedDs + a.todayRedNs
  }
  const neededToday = neededTodayRegular + augToday
  const regularGap = onDuty - neededToday
  const cushion = Math.max(0, regularGap)
  const relieverDemandFrac = regRelieverFrac - redRelieverFrac
  const relieversNeeded = Math.max(0, floorDemand(relieverDemandFrac))
  const lackingRelievers = Math.max(0, relieversNeeded - cushion)
  const status: RelieverStatus = lackingRelievers > 0 ? 'LACKING' : cushion > relieversNeeded ? 'EXCESS' : 'COMPLETE'
  const k = atoms.length === 1 ? atoms[0].k : parseRelieverRatio(mddbdoRatio)
  const denom = k ? cushion + todayRed / k : 0
  const mddbdo = k && denom > 0 ? requiredRegularWeek / denom : null
  const mddbdoState: MddbdoState =
    mddbdo === null || k === null ? 'undefined' : mddbdo <= k ? 'compliant' : mddbdo <= k + 0.5 ? 'warning' : 'noncompliant'
  return {
    k, onDuty, incoming, neededTodayRegular, augToday, neededToday, regularGap, cushion,
    regRelieverFrac, redRelieverFrac, relieverDemandFrac, relieversNeeded, lackingRelievers, status,
    requiredRegularWeek, todayRed, mddbdo, mddbdoState,
  }
}

export function computePoolFigures(atom: PoolAtom): PoolFigures {
  return combineAtoms([atom], atom.relieverRatio)
}
