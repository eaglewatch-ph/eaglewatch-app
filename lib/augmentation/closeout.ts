// lib/augmentation/closeout.ts

/** One augmenting guard's DTR row for a single work_date, as read from
 *  dtr_entries by lib/augmentation/closeout-data.ts (status='present' only —
 *  a non-present row is never passed in, so its absence from this list
 *  already means "not present that day"). */
export type DtrPresentRow = {
  workDate: string
  /** dtr_entries.shift — 'DS' | 'NS' on prod (written by the DAR/sound-off
   *  pipelines), possibly null for an old/incomplete row. */
  shift: string | null
  /** dtr_entries.hours_rendered — null while the shift is still open
   *  (no time_out yet, e.g. a DAR 'present' row filed mid-shift). */
  hoursRendered: number | null
}

export type PartialDay = {
  date: string
  renderedHours: number
  plannedHours: number
}

export type CloseoutComparison = {
  /** Planned day fully evidenced: correct shift, a closed (non-null)
   *  hours_rendered, and rendered hours >= the report's planned hours. */
  matched: string[]
  /** Planned day with no usable DTR evidence at all: no present row that
   *  date, wrong shift (e.g. the guard's regular day-shift row at the same
   *  site matching a night-shift report), or hours_rendered still null
   *  (an open/unfinished shift). */
  missed: string[]
  /** Planned day WITH a present, correct-shift, closed-hours DTR row, but
   *  rendered hours fall short of the report's planned hours — real
   *  evidence, just not a full day. Never included in `matched` or
   *  `missed`; always excludes isExactMatch. */
  partial: PartialDay[]
  /** DTR present days outside the planned [report_date, end_date] window.
   *  closeout-data.ts only ever reads DTR within that exact window, so this
   *  is structurally always empty today — kept for shape stability and any
   *  future caller that widens the read. */
  extra: string[]
  plannedCount: number
  matchedCount: number
  /** True only when every planned day is a full match — no missed, no
   *  partial, no extra. This is the sole gate autocomplete.ts checks before
   *  auto-closing a report (lib/augmentation/autocomplete.ts), so a partial
   *  or wrong-shift/open-hours day must never let this go true. */
  isExactMatch: boolean
}

/**
 * Does a dtr_entries.shift value correspond to an augmentation report's
 * 'day' | 'night' shift?
 *
 * This is NOT a new mapping — it replicates, case-insensitively, the one
 * canonical day/night <-> DS/NS grouping already used server-side by
 * compute_dtr_shift_sums (supabase/migrations/20260514160000_manhour_compute_dtr_shift_sums_rpc.sql:32-33):
 *   day   matches LOWER(shift) IN ('day', 'ds')
 *   night matches LOWER(shift) IN ('night', 'ns')
 * Prod dtr_entries.shift only ever holds 'DS' | 'NS' | NULL (verified via
 * execute_sql against rpsofnajoxtapqclvfyp), written from dar_entries.shift
 * ('DS' | 'NS') by dar_apply_entry_to_dtr — but the RPC also accepts the
 * lowercase 'day'/'night' spelling, so this stays in lockstep with it rather
 * than hard-coding only what's observed live today.
 */
export function dtrShiftMatchesReportShift(
  dtrShift: string | null | undefined,
  reportShift: 'day' | 'night',
): boolean {
  if (!dtrShift) return false
  const s = dtrShift.toLowerCase()
  return reportShift === 'day' ? s === 'day' || s === 'ds' : s === 'night' || s === 'ns'
}

/**
 * Compare the planned range days against the augmenting guard's actual DTR
 * presence (lib/augmentation/closeout-data.ts reads dtr_entries filtered to
 * this guard + this detachment + status='present' across the window).
 *
 * A planned day counts as fully MATCHED only if a present DTR row exists for
 * that date AND its shift corresponds to the report's shift (see
 * dtrShiftMatchesReportShift) AND hours_rendered is not null AND rendered
 * hours >= plannedHours. Anything with real evidence but short hours is
 * PARTIAL, not matched. Everything else (no row, wrong shift, still-open
 * hours) is MISSED — including the "guard's regular day-shift row matched a
 * night augmentation" and "hours_rendered NULL from an open DAR row" cases
 * this replaced (previously any status='present' row on the date matched,
 * regardless of shift or hours).
 */
export function compareCloseout(
  plannedDays: string[],
  dtrRows: DtrPresentRow[],
  reportShift: 'day' | 'night',
  plannedHours: number,
): CloseoutComparison {
  const byDate = new Map<string, DtrPresentRow>()
  for (const row of dtrRows) byDate.set(row.workDate, row)
  const plannedSet = new Set(plannedDays)

  const matched: string[] = []
  const missed: string[] = []
  const partial: PartialDay[] = []

  for (const day of plannedDays) {
    const row = byDate.get(day)
    const usable =
      row != null && dtrShiftMatchesReportShift(row.shift, reportShift) && row.hoursRendered != null
    if (!usable) {
      missed.push(day)
      continue
    }
    const renderedHours = row.hoursRendered as number
    if (renderedHours < plannedHours) {
      partial.push({ date: day, renderedHours, plannedHours })
    } else {
      matched.push(day)
    }
  }

  const extra = dtrRows
    .map((r) => r.workDate)
    .filter((d) => !plannedSet.has(d))
    .sort()

  return {
    matched,
    missed,
    partial,
    extra,
    plannedCount: plannedDays.length,
    matchedCount: matched.length,
    isExactMatch: missed.length === 0 && partial.length === 0 && extra.length === 0,
  }
}
