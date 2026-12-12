// Pure helpers for linking a SA sound-off duty's per-store inspection
// breakdown to the actual inspection reports.
//
// Inspections live in two per-client single-post tables (McDo + Planet
// Sports), each with its own list + detail route. The sound-off dashboard
// groups a duty's inspections into per-store buckets; these helpers turn a
// bucket (and the duty window) into the right URL:
//   - exactly one report for the store -> that report's detail page
//   - more than one                    -> the client's list, pre-filtered to
//                                          this SA + duty window + store
//   - "View all"                       -> the client's list for the whole duty
//                                          window (one link per client present)
//
// All routing is client-aware so a Planet Sports store never links to the
// McDo list (the bug the eager-list version had).

import { INSPECTION_LIST_PATH, INSPECTION_DETAIL_BASE } from './soundoff-inspection-routes'
import { compareInstants } from './sa-duty-timeline'
import { inspectionInstant } from '@/lib/inspections/inspection-instant'

export type InspectionClient = 'mcdo' | 'planet_sports'

export type InspectionStoreBucket = {
  name: string
  count: number
  storeId: string | null
  client: InspectionClient | null
  singleInspectionId: string | null
  // Mean of this store's reports' `overall_score` (1–5 scale), ignoring
  // unscored reports. Null when the bucket has no scored report.
  avgScore: number | null
  // How many of this store's reports are dated visits that started AFTER the End of the duty they sit under
  // (visitAfterDutyEnd). Informational only: it never changes where a report is placed or counted.
  visitedAfterEnd: number
}

// Colour band for an inspection score on the 1–5 scale. Single source of
// truth for score colouring — the per-client inspection detail pages map
// these bands to their class strings instead of re-deriving the thresholds.
export type ScoreBand = 'green' | 'amber' | 'red' | 'none'

export function scoreBand(v: number | null): ScoreBand {
  if (v == null) return 'none'
  if (v >= 4) return 'green'
  if (v >= 3) return 'amber'
  return 'red'
}

/**
 * Mean of a set of inspection scores, ignoring nulls (unscored reports),
 * rounded to one decimal. Returns null when nothing is scored. Use this for
 * BOTH the per-store average and the duty-level average — for the duty level
 * pass every report's score (not the per-store means), so a store with many
 * reports is weighted by its report count rather than counting as one.
 */
export function averageScore(scores: ReadonlyArray<number | null>): number | null {
  const vals = scores.filter((s): s is number => s != null)
  if (vals.length === 0) return null
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length
  return Math.round(mean * 10) / 10
}

/**
 * Does this inspection belong to the duty that started at `startIso` (and ends where the next Start, `nextStartIso`, begins)?
 * A report sits under the duty its VISIT started in (inspected_at); a legacy row with no visit date sits under the duty it was
 * filed in. The window is [start, nextStart): a visit exactly at the next Start belongs to the next duty. Instants are compared
 * with compareInstants, never as strings: a dated visit has no fractional seconds while a Start's timestamp can have up to six.
 */
export function inspectionInDutyWindow(
  insp: { inspected_at?: string | null; submitted_at: string },
  startIso: string,
  nextStartIso: string | null,
): boolean {
  const at = inspectionInstant(insp)
  return compareInstants(at, startIso) >= 0 && (nextStartIso === null || compareInstants(at, nextStartIso) < 0)
}

/**
 * Is this a DATED report whose visit started strictly after the End of the duty it sits under? Drives the "Visited after this duty
 * ended" hint on the duty cards; placement (inspectionInDutyWindow) is unchanged. False for an undated legacy report (visit_date null:
 * it is placed by filing time, so there is no visit to compare), for a duty with no End, and for a visit at or before the End. Compared
 * with compareInstants (the End can carry microseconds), never as strings or Date round trips.
 */
export function visitAfterDutyEnd(
  insp: { visit_date?: string | null; inspected_at?: string | null; submitted_at: string },
  endIso: string | null,
): boolean {
  if (!insp.visit_date || !endIso) return false
  return compareInstants(inspectionInstant(insp), endIso) > 0
}

export type DutyWindow = {
  saId: string
  fromIso: string
  toIso: string | null
}

// Lists moved into the Sound-off & Inspection tabs (2026-10-05); single
// reports stayed at their client address.
const LIST: Record<InspectionClient, string> = {
  mcdo: INSPECTION_LIST_PATH.mcdo,
  planet_sports: INSPECTION_LIST_PATH.planet_sports,
}
const DETAIL: Record<InspectionClient, string> = {
  mcdo: INSPECTION_DETAIL_BASE.mcdo,
  planet_sports: INSPECTION_DETAIL_BASE.planet_sports,
}

function windowParams(win: DutyWindow): URLSearchParams {
  const params = new URLSearchParams({ sa_id: win.saId, from: win.fromIso })
  if (win.toIso) params.set('to', win.toIso)
  return params
}

/**
 * Link for a single store bucket in the expanded breakdown.
 * - No client -> null.
 * - Exactly one report -> the report detail page (works even for an
 *   unassigned report — a detail link needs only the client + report id).
 * - Several reports at an assigned store -> the client list pre-filtered to
 *   SA + window + store.
 * - Several reports with no store (unassigned bucket) -> null; the "View all"
 *   link covers them since there's no store to scope by.
 */
export function storeInspectionHref(
  store: InspectionStoreBucket,
  win: DutyWindow,
): string | null {
  if (!store.client) return null
  if (store.singleInspectionId) return `${DETAIL[store.client]}/${store.singleInspectionId}`
  if (!store.storeId) return null
  const params = windowParams(win)
  params.set('store_id', store.storeId)
  return `${LIST[store.client]}?${params.toString()}`
}

// Fixed display order for per-client lines: McDonald's, then Planet Sports.
const CLIENT_ORDER: readonly InspectionClient[] = ['mcdo', 'planet_sports']

// Client names for link wording ("View 3 McDonald's reports").
export const INSPECTION_CLIENT_LABEL: Record<InspectionClient, string> = {
  mcdo: "McDonald's",
  planet_sports: 'Planet Sports',
}

/**
 * One whole-duty-window list link per client present in the duty, McDo first,
 * then Planet Sports. Each href carries the same query as the single-client
 * "View all" link (SA + duty window, no store), so the tab's duty-window
 * banner and "Show all" work unchanged. `count` is that client's report total.
 * Buckets with no client are not linkable and are left out, so a duty with
 * nothing linkable yields [].
 */
export function perClientInspectionHrefs(
  byStore: InspectionStoreBucket[],
  win: DutyWindow,
): { client: InspectionClient; count: number; href: string }[] {
  const counts = new Map<InspectionClient, number>()
  for (const b of byStore) {
    if (b.client) counts.set(b.client, (counts.get(b.client) ?? 0) + b.count)
  }
  const query = windowParams(win).toString()
  return CLIENT_ORDER.filter((client) => counts.has(client)).map((client) => ({
    client,
    count: counts.get(client)!,
    href: `${LIST[client]}?${query}`,
  }))
}

/**
 * "View all N reports" link for the whole duty window. Only resolvable when
 * every linkable inspection belongs to one client — a mixed McDo + Planet
 * Sports duty has no single combined list, so it returns null (the UI shows
 * one link per client from perClientInspectionHrefs instead). The unassigned
 * bucket carries its own client, so an all-unassigned single-client duty
 * still gets a working link.
 */
export function combinedInspectionHref(
  byStore: InspectionStoreBucket[],
  win: DutyWindow,
): string | null {
  const entries = perClientInspectionHrefs(byStore, win)
  return entries.length === 1 ? entries[0].href : null
}
