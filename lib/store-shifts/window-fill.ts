// lib/store-shifts/window-fill.ts
//
// Which duty-window pairs are complete / half-typed / blank, and which shifts the
// bulk backfill may fill. ONE predicate shared by buildDqFixContext (the dialog's
// site list) and windowCoverage (the note + `nowindow` filter), so the three can
// never disagree. No imports: manpower-rollup and load-dq-fix-context both use it.

export type WindowFill = 'complete' | 'partial' | 'blank'
export type ShiftFlags = { day: boolean; night: boolean }

/** '' and null are both blank — same as load-dq-fix-context's old `blank()`. */
export function windowFillState(start: string | null | undefined, end: string | null | undefined): WindowFill {
  if (start && end) return 'complete'
  if (start || end) return 'partial'
  return 'blank'
}

/** A shift is backfillable when it is flagged idof_no_window AND both columns are
 *  blank (a half-typed pair needs a person); a day-only client never gets night. */
export function backfillableShifts(
  flagged: ShiftFlags,
  state: Record<'day' | 'night', WindowFill>,
  dayOnly: boolean,
): ShiftFlags {
  return {
    day: flagged.day && state.day === 'blank',
    night: !dayOnly && flagged.night && state.night === 'blank',
  }
}
