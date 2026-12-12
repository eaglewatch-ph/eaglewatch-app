// lib/sa-inspections/det-visit.ts
// Detachment Inspections (sa_inspections_det, sa_inspections_planet_sports_det) carry the typed visit span in
// visit_date/end_date + the existing time_in/time_out columns. This is a thin adapter over the SP helpers
// (visit-span.ts: visitSpan / validateVisitSpan) that renames time_in/time_out to the helper's start_time/end_time,
// plus the pure twin of the backfill rule (supabase/migrations/20261218100100) and the owner edit-window rule.
// Pure: no clock reads, "today" is always passed in.

import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { MSG_EDIT_TOO_OLD, type StoredVisit } from './visit-fields'
import { VISIT_BACKDATE_DAYS, VISIT_MAX_MINS, visitSpan, type VisitSpan } from './visit-span'

export type DetVisitRow = {
  visit_date: string | null
  end_date: string | null
  time_in: string | null
  time_out: string | null
}

/** The credited span of a dated det row, or null when any part is missing/malformed or the span does not run forward. */
export function detVisitSpan(r: DetVisitRow): VisitSpan | null {
  return visitSpan({ visit_date: r.visit_date, end_date: r.end_date, start_time: r.time_in, end_time: r.time_out })
}

export function detVisitAsStored(r: DetVisitRow): StoredVisit {
  return { visit_date: r.visit_date, end_date: r.end_date, start_time: r.time_in, end_time: r.time_out }
}

export type DetFilingDerivation =
  | { dated: true; visit_date: string; end_date: string }
  | { dated: false; reason: 'missing_times' | 'time_24h' | 'zero_span' | 'span_over_12h' }
  | { dated: false; reason: 'overnight_proposed'; proposed: { visit_date: string; end_date: string } }

/** 'HH:MM' or 'HH:MM:SS' -> seconds since midnight (null when malformed). */
function secondsOf(t: string): number | null {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(t)
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0)
}

/** Manila wall clock ('HH:MM:SS') of an instant. Fixed +08:00 offset, read through toISOString (host-zone independent). */
function phtClockOf(iso: string): string {
  return new Date(new Date(iso).getTime() + 8 * 3600 * 1000).toISOString().slice(11, 19)
}

/**
 * The backfill rule (owner decision 2026-11-17) for an old det row, derived from when it was FILED. TWIN of the SQL
 * function `public.det_visit_dates_from_filing`: keep the two in sync (the shared fixture is
 * `__tests__/fixtures/det-backfill-cases.json`, also hard-coded in the pgTAP file).
 *  - same-day (time_in < time_out, span <= 12 h): dated `sd`/`sd` (sd = Manila date of the filing), whatever the filing clock;
 *  - overnight (time_out < time_in, span <= 12 h): NEVER dated here - proposed for the owner to approve row by row;
 *  - anything else (missing times, a 24:00 time, zero span, over 12 h): an exception with no proposal.
 */
export function deriveDetVisitFromFiling(a: { submittedAt: string; time_in: string | null; time_out: string | null }): DetFilingDerivation {
  const tin = a.time_in ? secondsOf(a.time_in) : null
  const tout = a.time_out ? secondsOf(a.time_out) : null
  if (tin === null || tout === null) return { dated: false, reason: 'missing_times' }
  if (tin >= 86_400 || tout >= 86_400) return { dated: false, reason: 'time_24h' }
  if (tin === tout) return { dated: false, reason: 'zero_span' }
  const overnight = tout < tin
  const spanSecs = overnight ? 86_400 - tin + tout : tout - tin
  if (spanSecs > VISIT_MAX_MINS * 60) return { dated: false, reason: 'span_over_12h' }
  const sd = phtDateOf(a.submittedAt)
  if (!overnight) return { dated: true, visit_date: sd, end_date: sd }
  const sc = secondsOf(phtClockOf(a.submittedAt)) as number
  return {
    dated: false,
    reason: 'overnight_proposed',
    proposed: tout <= sc
      ? { visit_date: addDaysPHT(sd, -1), end_date: sd }
      : { visit_date: sd, end_date: addDaysPHT(sd, 1) },
  }
}

/** The date an owner edit is judged by: the visit date, or for an undated row the Manila date it was filed. */
export function detEditAnchor(r: { visit_date: string | null; submitted_at: string }): string {
  return r.visit_date ?? phtDateOf(r.submitted_at)
}

/** Non-admin owner edit: the anchor may be at most 7 days back (inclusive). Null = allowed on age. */
export function detEditWindowError(anchor: string, today: string): string | null {
  return anchor < addDaysPHT(today, -VISIT_BACKDATE_DAYS) ? MSG_EDIT_TOO_OLD : null
}
