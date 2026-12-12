// lib/dar/schedule-match.ts
//
// "Are these times the schedule, or did somebody observe them?" — spec §5.9.
//
// `build-roster.ts` pre-fills a cell's time_in/time_out from the post's duty
// window and marks it `time_prefilled`, and the admin matrix greys it. But that
// flag never leaves the browser: `DarRowInput` has no field for it, so both
// write paths drop it, and a submitted row is indistinguishable from one a
// supervisor watched happen. Proven on prod 2026-09-14 — a smoke that touched
// only the guard picker still wrote 07:00 / 19:00 onto every row.
//
// The predicate is DERIVED HERE, on the server, from the same window the roster
// pre-filled from. That is deliberate:
//   * a client-sent flag is forgeable, and this one is an evidence claim;
//   * it also catches the supervisor who types the prescribed times by hand,
//     which a "did the input change?" flag never could;
//   * it needs no new field on the wire, so no write path can forget to send it.
//
// The cost is a false positive when a guard genuinely reported at exactly the
// prescribed minute on both ends. The flag is advisory — it blocks nothing —
// so a rare false positive is the right side to err on.

import { normalizeShiftTimesForSave } from './pht-time'
import { effectivePostWindows } from '@/lib/detachment-areas/area-hours'
import type { DetachmentDutyWindows, PostHoursOverride } from '@/lib/detachment-areas/types'

/** Same instant, however it is spelled (`+08:00` / `Z` / Postgres `+00`). */
function sameInstant(a: string | null, b: string | null): boolean {
  if (a == null || b == null) return false
  const ta = new Date(a).getTime()
  const tb = new Date(b).getTime()
  return !Number.isNaN(ta) && !Number.isNaN(tb) && ta === tb
}

/**
 * True when this row's times are the post's prescribed window for the shift
 * rather than an observation.
 *
 * A row with a matching time_in and no time_out (a DAR filed mid-shift) still
 * counts: the time_in on it was not observed either.
 *
 * Returns false when the site has no window for the shift — there is no
 * schedule to have come from, which is the four-of-six-sites case and also the
 * one where nothing pre-fills at all.
 */
export function timesAreFromSchedule(args: {
  timeIn: string | null
  timeOut: string | null
  workDate: string
  shift: 'DS' | 'NS'
  post: PostHoursOverride
  detachment: DetachmentDutyWindows
}): boolean {
  const { timeIn, timeOut, workDate, shift, post, detachment } = args
  if (!timeIn) return false

  const window = effectivePostWindows(post, detachment)[shift]
  if (!window) return false

  // Push the window through the same normaliser the write path uses, so the
  // night-shift roll (19:00 -> 07:00 next day) is applied to both sides of the
  // comparison rather than only to the value being saved.
  const scheduled = normalizeShiftTimesForSave(window.start, window.end, workDate)
  const actual = normalizeShiftTimesForSave(timeIn, timeOut, workDate)

  if (!sameInstant(actual.timeIn, scheduled.timeIn)) return false
  if (actual.timeOut == null) return true
  return sameInstant(actual.timeOut, scheduled.timeOut)
}
