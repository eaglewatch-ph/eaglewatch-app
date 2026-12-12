// lib/experience/milestone-progress.ts
// Guard-facing "next milestone + how far away" math. Client-safe (no server
// deps) — reuses MILESTONE_YEARS and the anniversary-year math already
// established for the Awards worklist (selectors.ts) rather than re-deriving
// it, so what a guard sees here always lines up with what HR will eventually
// action on that same open-stint clock.
import { MILESTONE_YEARS } from './constants'
import { anniversaryYears, anniversaryDateForYear } from './selectors'

export type NextMilestone = { years: number; anniversaryDate: string; daysAway: number }

/** Whole days between two YYYY-MM-DD date-only strings, noon-UTC anchored
 *  (timezone-safe per repo convention — see lib/experience/format.ts:fmtDate).
 *  Positive when `to` is after `from`. */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T12:00:00Z`)
  const b = Date.parse(`${to}T12:00:00Z`)
  return Math.round((b - a) / 86_400_000)
}

/**
 * Next 1/5/10-yr milestone strictly ahead of the years already completed
 * (from the guard's current open-stint start `os`), plus its calendar date
 * and days away from `today`. Null once every milestone in MILESTONE_YEARS
 * has already been completed — nothing left to count toward.
 */
export function nextMilestone(os: string, today: string): NextMilestone | null {
  const completedYears = anniversaryYears(os, today)
  const years = MILESTONE_YEARS.find((y) => y > completedYears)
  if (years == null) return null
  const anniversaryDate = anniversaryDateForYear(os, years)
  return { years, anniversaryDate, daysAway: daysBetween(today, anniversaryDate) }
}
