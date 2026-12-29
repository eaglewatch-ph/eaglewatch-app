import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'

/**
 * How to word a consecutive-duty streak, given what we know about how it began.
 *
 * A streak is built from attendance rows, so the day just before it decides what can be said. The SQL function
 * `duty_streak_start_evidence` (migration 20270314110000) is the source of truth, in this order:
 *
 *  - `rested`      a filed day_off / leave row, or an acknowledged leave movement.
 *  - `unknown`     the day predates the site's `dtr_filing_start_date`: no system was there to record anything.
 *  - `absent`      that day is filed absent. Never called a day off; the wording leaves the absence out, because it may be
 *                  filed at a site the reader has no access to.
 *  - `after_break` no duty in the six days before it: a first duty, or a break of 7+ days.
 *  - `filing_gap`  a blank day within a week of the last duty, with no duty at any site: a day off that was not filed.
 *
 * The count is exact for every value (owner 2026-12-29).
 *
 * Shared by the SA Non-Compliance report, the per-guard deviations panel, the Guard Fatigue anomaly card and the
 * fatigue digest so none of them words it differently.
 */
export type StreakStartEvidence = 'rested' | 'filing_gap' | 'absent' | 'after_break' | 'unknown'

export function streakDaysLabel(days: number): string {
  return `${days} consecutive days`
}

/** The day before a run of `days` consecutive duty days that ends on `lastDay`. */
export function dayBeforeRun(lastDay: string, days: number): string {
  return addDaysPHT(lastDay, -days)
}

/**
 * The short qualifier to hang off the label, or null when there is nothing to add.
 *
 * An absent value — an app deploy that lands ahead of the migration, a rolled-back preview — falls through to null
 * rather than branding every row.
 */
export function streakStartCaveat(
  evidence: StreakStartEvidence | null | undefined,
  dayBefore: string,
): string | null {
  if (evidence === 'filing_gap') return `no duty ${formatShortDatePHT(dayBefore)} (day off, not filed)`
  if (evidence === 'absent') return `no duty ${formatShortDatePHT(dayBefore)}`
  if (evidence === 'after_break') return 'first duty in over a week'
  if (evidence === 'unknown') return 'start unverified'
  return null
}

/** Detail cell for a `seven_day` attendance deviation row; `lastDay` is the row's work date. */
export function sevenDayDetail(
  days: number,
  evidence: StreakStartEvidence | null | undefined,
  lastDay: string,
): string {
  const caveat = streakStartCaveat(evidence, dayBeforeRun(lastDay, days))
  const label = streakDaysLabel(days)
  return caveat ? `${label} · ${caveat}` : label
}
