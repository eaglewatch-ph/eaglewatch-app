// lib/experience/tenure-filter.ts
// Shared `?tenure=` handling for the Lost drill-down: clicking the
// "Early exits" KPI tile narrows the Lost table (and its CSV) to the exits
// that tile counted. Same shape and same reasoning as reason-filter.ts — pure
// and dependency-light so the page and the export route resolve the param
// identically; a drift here would hand the admin a CSV that doesn't match the
// table they exported it from.
import { EARLY_EXIT_DAYS, MID_EARLY_EXIT_DAYS, isEarlyExit, isMidEarlyExit } from './early-attrition'

/** The two buckets the "Early exits" KPI tile reports, each drillable. */
export type TenureFilter = 'lt90' | 'd90_180'

const PREDICATES: Record<TenureFilter, (row: { tenureAtExitYears: number | null }) => boolean> = {
  lt90: isEarlyExit,
  d90_180: isMidEarlyExit,
}

/** Human label per bucket — shared by the Lost-table chip, the chart-panel
 *  note and the tile's own drill links so all three can never drift. */
export const TENURE_FILTER_LABELS: Record<TenureFilter, string> = {
  lt90: `Under ${EARLY_EXIT_DAYS} days`,
  d90_180: `${EARLY_EXIT_DAYS}–${MID_EARLY_EXIT_DAYS} days`,
}

/**
 * Canonicalise a `?tenure=` param, or null when absent/unrecognised. A stale
 * or hand-typed value degrades to "no filter" rather than an empty table —
 * the same posture as `?reason=` and the page's stale `?detachment=`.
 */
export function resolveTenureFilter(tenure: string | null | undefined): TenureFilter | null {
  return tenure === 'lt90' || tenure === 'd90_180' ? tenure : null
}

/**
 * Narrow already-window-scoped lost rows to one tenure bucket. Undated exits
 * are dropped by both predicates (an unknown stint length is neither early nor
 * mid-early) — which is exactly why the table header states the filtered count
 * instead of letting it silently disagree with the Lost KPI.
 */
export function filterByTenure<T extends { tenureAtExitYears: number | null }>(
  rows: T[], tenure: TenureFilter | null,
): T[] {
  return tenure ? rows.filter(PREDICATES[tenure]) : rows
}
