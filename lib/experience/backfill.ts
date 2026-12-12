// lib/experience/backfill.ts
// Pure validation + duration math for the prior-stint backfill worklist.
// Kept free of Supabase so the rules can be asserted without a database.
import { DAYS_PER_YEAR } from './constants'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export type StintDatesInput = {
  start: string
  end: string
  /** todayPHT() at call time. */
  today: string
  /** The guard's current (open) stint start — end must precede it. Null = unknown, rule skipped. */
  currentStintStart: string | null
}

export function validateStintDates(
  input: StintDatesInput,
): { ok: true } | { ok: false; error: string } {
  const { start, end, today, currentStintStart } = input
  if (!ISO_DATE_RE.test(start) || !ISO_DATE_RE.test(end)) {
    return { ok: false, error: 'Enter both dates as YYYY-MM-DD' }
  }
  if (Number.isNaN(Date.parse(start + 'T12:00:00Z')) || Number.isNaN(Date.parse(end + 'T12:00:00Z'))) {
    return { ok: false, error: 'Enter valid calendar dates' }
  }
  if (start > end) return { ok: false, error: 'Start date must be on or before the end date' }
  if (end > today) return { ok: false, error: 'End date cannot be in the future' }
  if (currentStintStart && end >= currentStintStart) {
    return { ok: false, error: `End date must be before the current stint start (${currentStintStart})` }
  }
  return { ok: true }
}

export type ExitStartInput = {
  start: string
  /** The episode's recorded exit date — the hard upper bound. */
  exitDate: string | null
  /** todayPHT() at call time. */
  today: string
}

/**
 * Validation for the "undated exit" half of the worklist: a terminal episode
 * that already HAS an exit date but no start date, so only the start is entered.
 *
 * The exit date is the upper bound (`episodes_dates_sane` enforces end >= start
 * at the DB too, but a friendly message beats a constraint violation). Note that
 * `exitDate` may itself be the 2026-05-27 bulk-close placeholder — it is still a
 * valid bound, because a stint cannot have started after the day its closure was
 * recorded.
 */
export function validateExitStartDate(
  input: ExitStartInput,
): { ok: true } | { ok: false; error: string } {
  const { start, exitDate, today } = input
  if (!ISO_DATE_RE.test(start)) return { ok: false, error: 'Enter the start date as YYYY-MM-DD' }
  if (Number.isNaN(Date.parse(start + 'T12:00:00Z'))) {
    return { ok: false, error: 'Enter a valid calendar date' }
  }
  if (start > today) return { ok: false, error: 'Start date cannot be in the future' }
  if (!exitDate) return { ok: false, error: 'This episode has no exit date — date it from the profile timeline instead' }
  if (start > exitDate) {
    return { ok: false, error: `Start date must be on or before the exit date (${exitDate})` }
  }
  return { ok: true }
}

/** Inclusive duration in years (matches the tenure view's day-count convention). */
export function stintYears(start: string, end: string): number {
  const days = (Date.parse(end + 'T12:00:00Z') - Date.parse(start + 'T12:00:00Z')) / 86_400_000 + 1
  return days / DAYS_PER_YEAR
}
