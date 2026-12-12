// lib/sa-inspections/visit-span.ts
// Pure helpers for the typed visit span on SP inspections (visit_date/end_date + start_time/end_time, all PHT wall
// clock). Payroll credits THIS span instead of the submit time, so the same helper is used by the ledger loader, the
// grid builder, both server actions and both forms. No clock reads: callers pass "today" in.

import { addDaysPHT, phtLocalToIso } from '@/lib/datetime/pht'
import { computeDurationMins } from '@/lib/sa-other/duration'

/** The form asks for a confirmation when the visit is longer than this. */
export const VISIT_CONFIRM_MINS = 360
/** The server refuses a visit longer than this. */
export const VISIT_MAX_MINS = 720
/** A non-admin may record a visit this many days back (inclusive), never in the future. */
export const VISIT_BACKDATE_DAYS = 7
/** The typed visit span and the separate "Time Spent (mins)" box may differ by this much before the forms hint. */
export const VISIT_TIME_SPENT_TOLERANCE_MINS = 15
/** Hidden field posted by the new forms; marks the payload FORMAT (not trusted provenance). */
export const VISIT_FIELDS_VERSION = '1'

type Part = string | null | undefined
export type VisitSpanInput = { visit_date: Part; end_date: Part; start_time: Part; end_time: Part }
export type VisitSpan = { startIso: string; endIso: string; mins: number; overnight: boolean }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

/** A real calendar date in 'YYYY-MM-DD' form (rejects 2026-13-45 and 2026-02-30). */
function isRealDate(d: string): boolean {
  if (!DATE_RE.test(d)) return false
  const t = new Date(`${d}T12:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d
}

/**
 * The real span of a dated visit: PHT wall time -> UTC ISO, minutes, and whether it crosses midnight.
 * Null when any part is missing/malformed or the span does not run forward (end <= start), so a caller can
 * never credit a nonsense interval.
 */
export function visitSpan(r: VisitSpanInput): VisitSpan | null {
  const { visit_date, end_date, start_time, end_time } = r
  if (!visit_date || !end_date || !start_time || !end_time) return null
  if (!isRealDate(visit_date) || !isRealDate(end_date)) return null
  if (!TIME_RE.test(start_time) || !TIME_RE.test(end_time)) return null
  const startIso = phtLocalToIso(`${visit_date}T${start_time}`)
  const endIso = phtLocalToIso(`${end_date}T${end_time}`)
  if (!startIso || !endIso) return null
  const mins = computeDurationMins({ activity_date: visit_date, end_date, time_in: start_time, time_out: end_time })
  if (mins <= 0) return null
  return { startIso, endIso, mins, overnight: end_date > visit_date }
}

/**
 * Non-blocking cross-check of the typed visit span against the separate "Time Spent (mins)" number. Returns the pair
 * when they differ by more than the tolerance (an AM/PM slip or a stale number), else null. 0 is a real answer.
 */
export function visitTimeSpentMismatch(
  spanMins: number | null | undefined,
  timeSpentMins: number | null | undefined,
): { spanMins: number; timeSpentMins: number } | null {
  if (spanMins == null || timeSpentMins == null) return null
  if (Number.isNaN(spanMins) || Number.isNaN(timeSpentMins) || spanMins < 0 || timeSpentMins < 0) return null
  if (Math.abs(spanMins - timeSpentMins) <= VISIT_TIME_SPENT_TOLERANCE_MINS) return null
  return { spanMins, timeSpentMins }
}

const MSG_PRESENCE = 'Visit Date and End Date must both be filled in, or both left blank.'
const MSG_TIMES = 'Start Time and End Time are required with the visit dates.'
const MSG_VALID = 'Visit Date and End Date must be valid dates.'
const MSG_END_BEFORE = 'End date cannot be before the visit date.'
const MSG_TOO_FAR = 'End Date can be at most one day after the Visit Date.'
const MSG_SAME_DAY = 'For a same-day visit, End Time must be after Start Time. For an overnight visit, set End Date to the next day.'
const MSG_TOO_LONG = "A store visit can't be longer than 12 hours — check AM/PM."

/**
 * Validates the RAW typed fields. Neither date given = a legacy (undated) submission = null (the caller decides
 * whether dates are required). One date without the other is refused here, before any defaulting.
 */
export function validateVisitSpan(r: VisitSpanInput): string | null {
  const hasVisit = !!r.visit_date
  const hasEnd = !!r.end_date
  if (hasVisit !== hasEnd) return MSG_PRESENCE
  if (!hasVisit) return null
  const { visit_date, end_date, start_time, end_time } = r as Record<keyof VisitSpanInput, string>
  if (!start_time || !end_time) return MSG_TIMES
  if (!isRealDate(visit_date) || !isRealDate(end_date) || !TIME_RE.test(start_time) || !TIME_RE.test(end_time)) return MSG_VALID
  if (end_date < visit_date) return MSG_END_BEFORE
  if (end_date > addDaysPHT(visit_date, 1)) return MSG_TOO_FAR
  const mins = computeDurationMins({ activity_date: visit_date, end_date, time_in: start_time, time_out: end_time })
  if (mins <= 0) return MSG_SAME_DAY
  if (mins > VISIT_MAX_MINS) return MSG_TOO_LONG
  return null
}

/** Non-admin window: a visit date must be <= today and >= today - 7 days (PHT). `todayPht` is passed in. */
export function validateVisitDateWindow(visitDate: string, todayPht: string): string | null {
  if (visitDate > todayPht) return "A visit date can't be in the future."
  if (visitDate < addDaysPHT(todayPht, -VISIT_BACKDATE_DAYS)) return 'This visit date is more than 7 days ago. Ask an admin to record it.'
  return null
}
