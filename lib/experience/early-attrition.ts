// lib/experience/early-attrition.ts
// "% of exits within the first 90 days" — the early-attrition KPI. Answers
// "are the people we lose people we only just hired?", which the tenure-at-exit
// median can't: a median of 2.1 yrs is compatible with a third of leavers
// walking inside their first quarter.
//
// Only DATED exits can be classified — a closing episode with no recorded
// start date has an unknown stint length (LostRow.tenureAtExitYears null), and
// counting those as 0 would report every reseed/xls-import row as an early
// exit. They are excluded from the ratio and reported separately (`undated`)
// so the UI can say how many exits the figure could not speak for, the same
// posture as the exit-timing median (see lib/experience/exit-timing.ts).
import { DAYS_PER_YEAR, isNeverStartedExit } from './constants'
import { trailing12Months } from './flow'
import type { EarlyAttritionByReason, EarlyAttritionKpi, EarlyAttritionPoint, LostRow } from './types'

/** "Within the first 90 days" — a stint of 0–89 whole days. Day 90 is the 91st
 *  day on post, so the comparison is strict (`< 90`). */
export const EARLY_EXIT_DAYS = 90

/** Upper edge of the "settled in, still left early" follow-on bucket, reported
 *  as context beside the headline (a 90-day figure alone hides a cliff that
 *  merely sits just past the cutoff). */
export const MID_EARLY_EXIT_DAYS = 180

// Compared in YEARS, not days: LostRow.tenureAtExitYears is `wholeDays /
// DAYS_PER_YEAR`, so dividing the threshold the same way makes the boundary
// bit-exact (multiplying the row back up to days would not be).
const EARLY_EXIT_YEARS = EARLY_EXIT_DAYS / DAYS_PER_YEAR
const MID_EARLY_EXIT_YEARS = MID_EARLY_EXIT_DAYS / DAYS_PER_YEAR

type TenureRow = { tenureAtExitYears: number | null }

/** True for a dated exit inside the first 90 days. Undated => false (unknown,
 *  not early) — shared with the `?tenure=` drill-down so the table the KPI
 *  links to can never classify a row differently from the KPI itself. */
export function isEarlyExit(row: TenureRow): boolean {
  return row.tenureAtExitYears != null && row.tenureAtExitYears < EARLY_EXIT_YEARS
}

/** True for a dated exit at 90–179 days. */
export function isMidEarlyExit(row: TenureRow): boolean {
  return row.tenureAtExitYears != null
    && row.tenureAtExitYears >= EARLY_EXIT_YEARS
    && row.tenureAtExitYears < MID_EARLY_EXIT_YEARS
}

/** Early-attrition roll-up over an already-scoped set of lost rows.
 *
 *  Back-outs are out of BOTH sides of the ratio (their own `backouts` count,
 *  not `undated`): a back-out never started, so "left within the first 90
 *  days" doesn't describe them — it describes guards who served and quit
 *  early. Before this exclusion they were 175 of the 314 "early exits" and
 *  made the headline read as an onboarding failure when more than half of it
 *  was a recruitment-pipeline loss. */
export function earlyAttrition(lost: LostRow[]): EarlyAttritionKpi {
  let early = 0
  let midEarly = 0
  let dated = 0
  let backouts = 0
  for (const r of lost) {
    if (isNeverStartedExit(r.reason)) { backouts += 1; continue }
    if (r.tenureAtExitYears == null) continue
    dated += 1
    if (isEarlyExit(r)) early += 1
    else if (isMidEarlyExit(r)) midEarly += 1
  }
  return {
    // null (not 0) when nothing is classifiable — "no dated exits" is not "no
    // early exits", and a 0% tile would read as good news.
    pct: dated > 0 ? (early / dated) * 100 : null,
    early,
    midEarly,
    dated,
    undated: lost.length - dated - backouts,
    backouts,
    total: lost.length,
  }
}

/** Same roll-up bucketed by exit month over the trailing 12 months (oldest
 *  first) — the KPI tile's sparkline. Months with no dated exit carry
 *  `pct: null`, which the sparkline renders as a break rather than a zero. */
export function earlyAttritionSeries(lost: LostRow[], today: string): EarlyAttritionPoint[] {
  const months = trailing12Months(today)
  const byMonth = new Map<string, LostRow[]>()
  for (const r of lost) {
    const k = r.exitDate.slice(0, 7)
    const cur = byMonth.get(k)
    if (cur) cur.push(r)
    else byMonth.set(k, [r])
  }
  return months.map(month => ({ month, ...earlyAttrition(byMonth.get(month) ?? []) }))
}

/**
 * Same roll-up split by exit reason — "are our early leavers quitting or being
 * dismissed?", which is a different management problem from either direction.
 * A back-out rate concentrated in the first 90 days is a recruitment/onboarding
 * signal; early DISMISSALS are a screening signal.
 *
 * Sorted by early-exit count descending (biggest source first), with the reason
 * key as a deterministic tiebreak. Reasons with no exit at all are absent
 * rather than plotted as an empty bar; a reason whose exits are ALL undated is
 * kept (its `total` is real) but carries `pct: null`.
 *
 * Back-outs get NO row: with their tenure nulled (never started) the group
 * would render a dead "Back-out — 0 early" bar under a panel about guards who
 * served and left early. The host panel reports the back-out count from
 * `earlyAttrition().backouts` in prose instead — the earlier caveat line
 * ("back-outs are 100% early by definition") is now structural.
 *
 * NOT the same thing as the deferred "exit-timing split by reason" (C1): that
 * one splits a MEDIAN, which undated rows distort. This is a ratio that already
 * excludes them.
 */
export function earlyAttritionByReason(lost: LostRow[]): EarlyAttritionByReason[] {
  const byReason = new Map<string, LostRow[]>()
  for (const r of lost) {
    if (isNeverStartedExit(r.reason)) continue
    const cur = byReason.get(r.reason)
    if (cur) cur.push(r)
    else byReason.set(r.reason, [r])
  }
  return [...byReason.entries()]
    .map(([reason, rows]) => ({ reason, ...earlyAttrition(rows) }))
    .sort((a, b) => b.early - a.early || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
}
