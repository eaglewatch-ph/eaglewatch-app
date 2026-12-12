// lib/doc201/backlog-rising.ts
//
// Pure fold over the per-detachment monthly backlog series: "which sites have
// gone UP N months running?" (§3e item 10). No Supabase, no clock, no React —
// vitest-covered.
//
// ⚠️ THE ONE TRAP, and the reason this module exists rather than a three-line
// reduce at the call site: months before `DOC201_HISTORY_EXACT_FROM_MONTH` are
// RECONSTRUCTION ESTIMATES (floors). The reconstruction can only see renewals
// the event ledger recorded, and that ledger begins 2026-07-20 — so earlier
// months systematically UNDERCOUNT, which makes the series slope upward on its
// own. A streak counted across that boundary would fire on the reconstruction's
// bias, not on a real trend, and it would fire on almost every site at once.
//
// So the streak is counted over EXACT months only. As of Aug 2026 that leaves
// exactly two (Jul, Aug) = ONE month-over-month delta, so a rule needing two
// consecutive rises genuinely cannot fire yet. `describeReadiness` exists so the
// rule can SAY that rather than silently reporting "0 flagged" forever, which
// would read as "nothing is wrong".

import { DOC201_HISTORY_EXACT_FROM_MONTH } from './expired-history'

/** Consecutive month-over-month RISES required to flag a site. Two is the
 *  smallest streak that is not just noise — one bad month is a month. */
export const DOC201_RISING_MONTHS = 2

/** A site with fewer than this many expired documents is not flagged however
 *  its line is sloping: a 3 → 4 → 5 climb is a rounding error at a site with
 *  five guards, and the anomalies card is for things worth a phone call.
 *  Calibrated against the p50 site backlog (~25 on 2026-08-25). */
export const DOC201_RISING_MIN_BACKLOG = 40

export interface BacklogSeriesPoint {
  month: string // 'YYYY-MM'
  count: number
}

export interface RisingBacklog {
  detachmentId: string
  /** Consecutive rises ending at the latest exact month. */
  streak: number
  /** Backlog in the latest exact month. */
  latest: number
  latestMonth: string
  /** Total added across the streak. */
  added: number
  /** The months the streak covers, oldest first — including the month BEFORE
   *  the first rise, because a rise is measured against it. */
  months: string[]
}

/** Only months at or after the exact-from boundary, oldest first. */
export function exactMonthsOnly(
  points: readonly BacklogSeriesPoint[],
  exactFrom: string = DOC201_HISTORY_EXACT_FROM_MONTH,
): BacklogSeriesPoint[] {
  return points
    .filter((p) => p.month >= exactFrom)
    .sort((a, b) => a.month.localeCompare(b.month))
}

/**
 * Longest run of consecutive rises ending at the LAST point — which is the
 * only run that matters, because "was rising in April" is history, not an
 * anomaly. Returns 0 when the series is flat, falling, or too short.
 */
export function trailingRiseStreak(points: readonly BacklogSeriesPoint[]): number {
  let streak = 0
  for (let i = points.length - 1; i > 0; i--) {
    if (points[i].count > points[i - 1].count) streak += 1
    else break
  }
  return streak
}

/**
 * How many exact months the series carries, and therefore whether a rule
 * needing `required` consecutive rises can fire AT ALL yet.
 *
 * A rise needs two points, so N rises need N+1 months. Reporting this is the
 * difference between "no site is rising" (a finding) and "this rule cannot
 * speak yet" (not a finding).
 */
export function describeReadiness(
  monthsAvailable: number,
  required: number = DOC201_RISING_MONTHS,
  exactFrom: string = DOC201_HISTORY_EXACT_FROM_MONTH,
): { ready: boolean; needed: number; available: number; note: string } {
  const needed = required + 1
  const ready = monthsAvailable >= needed
  return {
    ready,
    needed,
    available: monthsAvailable,
    note: ready
      ? ''
      : `Needs ${needed} months of exact data to see ${required} consecutive rises; ` +
        `${monthsAvailable} available so far (exact figures start ${exactFrom} — earlier months are ` +
        `reconstruction estimates that slope upward on their own).`,
  }
}

/**
 * Fold a whole org's series into the sites that are climbing.
 *
 * `seriesByDetachment` is keyed by detachment id. Sorted worst-first: longest
 * streak, then most added, then largest backlog.
 */
export function findRisingBacklogs(
  seriesByDetachment: ReadonlyMap<string, readonly BacklogSeriesPoint[]>,
  opts?: { required?: number; minBacklog?: number; exactFrom?: string },
): { rising: RisingBacklog[]; readiness: ReturnType<typeof describeReadiness> } {
  const required = opts?.required ?? DOC201_RISING_MONTHS
  const minBacklog = opts?.minBacklog ?? DOC201_RISING_MIN_BACKLOG
  const exactFrom = opts?.exactFrom ?? DOC201_HISTORY_EXACT_FROM_MONTH

  // Readiness is a property of the DATA, not of any one site, so it is measured
  // on the longest series present rather than per detachment.
  let maxExactMonths = 0
  const rising: RisingBacklog[] = []

  for (const [detachmentId, raw] of seriesByDetachment) {
    const points = exactMonthsOnly(raw, exactFrom)
    if (points.length > maxExactMonths) maxExactMonths = points.length
    if (points.length < required + 1) continue

    const streak = trailingRiseStreak(points)
    if (streak < required) continue

    const last = points[points.length - 1]
    if (last.count < minBacklog) continue

    const first = points[points.length - 1 - streak]
    rising.push({
      detachmentId,
      streak,
      latest: last.count,
      latestMonth: last.month,
      added: last.count - first.count,
      months: points.slice(points.length - 1 - streak).map((p) => p.month),
    })
  }

  rising.sort((a, b) => b.streak - a.streak || b.added - a.added || b.latest - a.latest)
  return { rising, readiness: describeReadiness(maxExactMonths, required, exactFrom) }
}
