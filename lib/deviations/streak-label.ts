import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'

/**
 * How to word a consecutive-duty streak, given what we know about how it began.
 *
 * A streak is built from attendance rows, so the day just before it decides what can be said. The SQL function
 * `duty_streak_start_evidence` (migration 20270314110000) is the source of truth, in this order:
 *
 *  - `rested`      a filed day_off / leave row, or an acknowledged leave movement.
 *  - `unknown`     the day predates the site's `dtr_filing_start_date`: no system was there to record anything.
 *  - `absent`      that day is filed absent. Never called a day off; the wording leaves the absence out.
 *  - `after_break` no duty in the six days before it: a first duty, or a break of 7+ days.
 *  - `unfiled_off` a blank day within a week of the last duty, with no duty at any site: a day off that was not filed.
 *
 * `filing_gap` stays because the app goes live before the migration: until then the database returns it for absences and
 * long breaks too, so it is never worded as a day off.
 *
 * Below the admin tier `absent`, `after_break`, `unfiled_off` and `filing_gap` are one value, `no_duty` (owner 2026-12-29): any difference
 * would let a reader work out an absence filed at a site they do not handle. The two streak RPCs do this for a signed-in
 * caller; text built for such a reader from a service-key read goes through `evidenceBelowAdmin`.
 *
 * The count is exact for every value (owner 2026-12-29).
 *
 * Shared by the SA Non-Compliance report, the per-guard deviations panel, the Guard Fatigue anomaly card and the
 * fatigue digest so none of them words it differently.
 */
export type StreakStartEvidence = 'rested' | 'unfiled_off' | 'filing_gap' | 'absent' | 'after_break' | 'no_duty' | 'unknown'

/** What a reader below the admin tier may be told about a stored value. */
export function evidenceBelowAdmin(evidence: StreakStartEvidence | null): StreakStartEvidence | null {
  return evidence === 'absent' || evidence === 'after_break' || evidence === 'unfiled_off' || evidence === 'filing_gap'
    ? 'no_duty'
    : evidence
}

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
  if (evidence === 'unfiled_off') return `no duty ${formatShortDatePHT(dayBefore)} (day off, not filed)`
  if (evidence === 'absent' || evidence === 'no_duty' || evidence === 'filing_gap') return `no duty ${formatShortDatePHT(dayBefore)}`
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
