/**
 * How to word a consecutive-duty streak, given what we know about how it began.
 *
 * A streak is built from the days we have attendance records for, so the day
 * immediately before it can be one of three things — see the SQL function
 * `duty_streak_start_evidence` (migration 20260818140000), which is the source
 * of truth:
 *
 *  - `rested`     an observed rest day (a day_off or leave DTR row, or an
 *                 acknowledged leave movement). The run is exactly what it says.
 *  - `filing_gap` the site was already filing attendance that day, but nothing
 *                 was filed for this guard. A missed filing, not a rest day —
 *                 so the true run may be LONGER than the number we can see.
 *                 Rendered with a "+" for exactly that reason.
 *  - `unknown`    the day predates the site's `dtr_filing_start_date`, so there
 *                 was no system there to record anything. Nothing can be said.
 *
 * Shared by the SA Non-Compliance report, the per-guard deviations panel and
 * the Guard Fatigue anomaly card so the three never word it differently.
 */
export type StreakStartEvidence = 'rested' | 'filing_gap' | 'unknown'

/**
 * The day count, with a `+` when the record before the run is incomplete.
 * `18+ consecutive days` reads as "at least 18" — which is the honest claim
 * when the preceding day was never filed.
 */
export function streakDaysLabel(
  days: number,
  evidence: StreakStartEvidence | null | undefined,
): string {
  return evidence === 'filing_gap'
    ? `${days}+ consecutive days`
    : `${days} consecutive days`
}

/**
 * The short qualifier to hang off the label, or null when the start is proven.
 *
 * Only the two known-uncertain verdicts produce a caveat. An absent value — an
 * app deploy that lands ahead of the migration, a rolled-back preview — falls
 * through to null and renders exactly as it did before, rather than branding
 * every row.
 */
export function streakStartCaveat(
  evidence: StreakStartEvidence | null | undefined,
): string | null {
  if (evidence === 'filing_gap') return 'prior day unfiled'
  if (evidence === 'unknown') return 'start unverified'
  return null
}

/** Detail cell for a `seven_day` attendance deviation row. */
export function sevenDayDetail(
  days: number,
  evidence: StreakStartEvidence | null | undefined,
): string {
  const caveat = streakStartCaveat(evidence)
  const label = streakDaysLabel(days, evidence)
  return caveat ? `${label} · ${caveat}` : label
}
