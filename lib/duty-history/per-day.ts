// lib/duty-history/per-day.ts
//
// Builds the Duty History heatmap's per-day list. Split out of the tab's
// queries.ts so the leave overlay is testable without a Supabase client.
//
// WHY THIS EXISTS
// The Duty History tab has always rendered a `leave` legend swatch that no
// calendar cell could ever match: its mapper read `dtr_entries` alone, and
// leave does not live there. On prod, `dtr_entries.status` has ZERO `leave`
// rows — real leave is 822 `guard_movement_reports` rows (705 acknowledged,
// 2,985 guard-days, 515 guards), and **97.4% of those guard-days have no DTR
// row at all**. Leave shows up as a GAP in the DTR table.
//
// That last number is the reason this module walks the calendar instead of
// just tagging the rows it fetched: tagging leave only where a DTR row already
// exists would have lit up ~2.6% of leave days and left the swatch effectively
// dead. The overlay has to MANUFACTURE days for the gaps.
//
// The window rule itself is NOT reimplemented here — it lives in
// lib/movements/leave-window.ts (the TS mirror of the SQL in
// 20260907160000_streak_leave_window_ends_on_return.sql). This module only
// decides which dates to ask about. See that file's header for why a fourth
// hand-written copy of the rule would be a bug waiting to happen.

import { isDateOnLeave, type LeaveMovement } from '@/lib/movements/leave-window'
import type { DtrPerDay } from './period-summary'
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'

/** The three dtr_entries columns the heatmap status is derived from. */
export type DtrDayRow = {
  work_date: string
  status: string | null
  is_undertime: boolean | null
}

const addUtcDay = (iso: string): string => addDaysPHT(iso, 1)

/** The longest run of blank days between two duty days that still reads as days off (matches the SQL `after_break` rule). */
const MAX_UNFILED_GAP = 6

/** A dtr row read with the embed `detachments!detachment_id(dtr_filing_start_date)`. */
export type DutyDateRow = {
  work_date: string
  status: string | null
  detachments?: { dtr_filing_start_date: string | null } | null
}

/** The filing start date of each duty day's site, keyed by the duty date (one dtr row per guard and day). */
export function filingStartsByDutyDate(rows: readonly DutyDateRow[]): Map<string, string | null> {
  return new Map(
    rows.filter((r) => r.status === 'present').map((r) => [r.work_date, r.detachments?.dtr_filing_start_date ?? null]),
  )
}

/**
 * Days off that were not filed: blank dates between two consecutive duty days with 1 to 6 days between them. A date with
 * ANY dtr row, at any site, or on leave is not one. Never before the first duty, after the last, or inside a longer break.
 *
 * Nor is a date on which the site of the NEXT duty (the first after the gap) was not filing yet, or a date before a site
 * with no filing start. The SQL `duty_streak_start_evidence` answers `unknown` there, ahead of `unfiled_off`. Each date of
 * a gap is judged on its own; the site of the duty before the gap plays no part.
 *
 * @param dutyDates every `present` work_date of the guard at any site, ASCENDING.
 * @param rowDates every work_date that has a dtr row of any status, among the rows the reader is to see.
 * @param filingStarts the filing start date of each duty date's site (`filingStartsByDutyDate`); a missing date is unknown.
 * @param mayBound row scope: whether the viewer may read the duty on that date. A break is left out unless both its duties qualify.
 */
export function unfiledDaysOff(
  dutyDates: readonly string[],
  rowDates: ReadonlySet<string>,
  onLeave: (date: string) => boolean,
  filingStarts: ReadonlyMap<string, string | null>,
  mayBound: (date: string) => boolean = () => true,
): string[] {
  const out: string[] = []
  for (let i = 1; i < dutyDates.length; i++) {
    const gap = diffDaysPHT(dutyDates[i - 1]!, dutyDates[i]!) - 1
    if (gap < 1 || gap > MAX_UNFILED_GAP) continue
    if (!mayBound(dutyDates[i - 1]!) || !mayBound(dutyDates[i]!)) continue
    const filingStart = filingStarts.get(dutyDates[i]!)
    if (!filingStart) continue
    for (let iso = addUtcDay(dutyDates[i - 1]!); iso < dutyDates[i]!; iso = addUtcDay(iso)) {
      if (iso >= filingStart && !rowDates.has(iso) && !onLeave(iso)) out.push(iso)
    }
  }
  return out
}

/**
 * Per-day heatmap statuses for one guard over one year.
 *
 * Precedence, matching `v_dtr_consecutive_streaks`:
 *   1. inside an acknowledged leave window -> `leave`
 *   2. a `day_off` DTR row                 -> `day_off`
 *   3. an `absent` DTR row                 -> `absent`
 *   4. a DTR row flagged is_undertime      -> `undertime`
 *   5. any other DTR row                   -> `on_time`
 *
 * Leave outranks a DTR row because the matview does the same thing: a
 * `day_off` row falling inside a leave window is excluded from off-streaks,
 * i.e. it reads as leave, not as a day off. A `present` row can never be
 * inside a window — filing duty is itself what closes the window
 * (`leaveWindowEnd` takes the first duty day on/after the leave started), so
 * rule 1 can never swallow a day the guard actually worked.
 *
 * Rules 2 and 3 are mutually exclusive (a row has one status), so their order
 * relative to each other is cosmetic. `absent` sits below leave for the same
 * reason `day_off` does: an absence filed inside an acknowledged leave window
 * is a filing artefact, and an `absent` row does NOT close the window — only
 * a `present` one does. Without rule 3, an absent row fell through to
 * `on_time` and painted the cell green; the status is written today by the
 * DMC edit modal and by `upsert_dtr_from_dar` for AWOL / SUSP / UI / RTB.
 *
 * @param dutyDates every `present` work_date for this guard, ASCENDING and
 *   NOT clipped to the year — the duty day that ends a leave is routinely
 *   outside the year being viewed.
 * @param throughIso last date to manufacture a leave day for. Callers pass
 *   min(end of year, today): an open-ended leave has a null window end, and
 *   without this bound it would paint the rest of the calendar year blue.
 * @param filingStarts see `unfiledDaysOff`.
 */
export function buildPerDay(args: {
  dtrRows: readonly DtrDayRow[]
  leaveMovements: readonly LeaveMovement[]
  dutyDates: readonly string[]
  filingStarts: ReadonlyMap<string, string | null>
  firstIso: string
  throughIso: string
}): DtrPerDay[] {
  const { dtrRows, leaveMovements, dutyDates, filingStarts, firstIso, throughIso } = args

  const onLeave = (date: string) => isDateOnLeave(date, leaveMovements, dutyDates)

  const perDay: DtrPerDay[] = []
  const seen = new Set<string>()

  for (const r of dtrRows) {
    seen.add(r.work_date)
    perDay.push({
      date: r.work_date,
      status: onLeave(r.work_date)
        ? 'leave'
        : r.status === 'day_off'
          ? 'day_off'
          : r.status === 'absent'
            ? 'absent'
            : r.is_undertime
              ? 'undertime'
              : 'on_time',
    })
  }

  // The gaps: leave-covered days with no DTR row of their own.
  for (let iso = firstIso; iso <= throughIso; iso = addUtcDay(iso)) {
    if (seen.has(iso)) continue
    if (onLeave(iso)) perDay.push({ date: iso, status: 'leave' })
  }

  // Days off nobody filed, within the same bounds. `seen` holds every dtr row of the year, and the reader is all-site
  // (the page is requireAdmin-gated), so a day worked or filed anywhere is never one.
  for (const date of unfiledDaysOff(dutyDates, seen, onLeave, filingStarts)) {
    if (date >= firstIso && date <= throughIso) perDay.push({ date, status: 'unfiled_off' })
  }

  perDay.sort((a, b) => a.date.localeCompare(b.date))
  return perDay
}
