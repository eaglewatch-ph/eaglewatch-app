// lib/dar-coverage-cap.ts
//
// The date rules and length cap on one DAR coverage grant (both ends real YYYY-MM-DD days, as isCoverageActiveOn needs; at most 60 days), for the WRITE path (the admin grant actions). Kept out of lib/coverage-windows-core.ts on
// purpose: that module is the read-only twin of the RLS coverage arm and only read paths may import it (coverage-read-only-ratchet).
import { diffDaysPHT } from '@/lib/datetime/pht'
import { isDayKey } from '@/lib/notifications/coverage-window'

/** One coverage grant spans at most this many days, both ends counted (dar_supervisor_coverage_max_60_days, 20270120100300; owner decision 2026-12-04, #2985). */
export const MAX_COVERAGE_GRANT_DAYS = 60

/** A plain YYYY-MM-DD key that is also a real calendar day (2026-02-30, 2026-13-01 and year 0000 are not). */
function isRealDay(d: string): boolean {
  if (!isDayKey(d) || d.startsWith('0000-')) return false
  const date = new Date(`${d}T12:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === d
}

/** The refusal text for a grant whose dates are not real YYYY-MM-DD days (Postgres would take 'infinity' or a 5-digit year, then the app would deny the scan), end before start, or run longer than the cap, else null. The database check is the backstop. */
export function coverageWindowCapError(from: string, until: string): string | null {
  if (!isRealDay(from) || !isRealDay(until)) return 'Enter the coverage dates as calendar days (YYYY-MM-DD).'
  const days = diffDaysPHT(from, until) + 1
  if (days < 1) return 'The coverage end date must be on or after the start date.'
  return days > MAX_COVERAGE_GRANT_DAYS
    ? `A coverage grant can run for at most ${MAX_COVERAGE_GRANT_DAYS} days (this one is ${days}). Shorten the dates, or grant the rest later.`
    : null
}
