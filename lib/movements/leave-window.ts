// lib/movements/leave-window.ts
//
// The TS mirror of the duty-streak leave window that lives in SQL in
// `supabase/migrations/20260907160000_streak_leave_window_ends_on_return.sql`
// (`v_dtr_consecutive_streaks` and `duty_streak_is_bounded()`).
//
// WHY THIS MODULE EXISTS
// The same rule was written out by hand in three places — the matview, the
// reference function, and the consecutive-duty panel — and all three were wrong
// in the same two ways for months:
//
//  1. Each hard-coded FIVE leave movement types. The
//     guard_movement_reports_movement_type_check constraint defines EIGHT, so
//     paternity, educational and 201-completion leave read as ordinary duty.
//  2. Each treated `expected_return IS NULL` as "on leave forever". 70
//     acknowledged leave movements on prod are open-ended; 21 guards had 71
//     filed duty days silently swallowed, one of them for 17 straight days
//     while back on duty and filing daily.
//
// Nothing can make TypeScript and SQL share one expression, so this module is
// the single TS copy and carries the pointer back to the SQL. Arm C6 of
// `scripts/test_streak_bounds_agreement.sql` is what actually enforces the SQL
// side.
//
// Dependency-free on purpose: server components, client components and tests
// all import it.

/**
 * The leave movement types that credit a guard with REST for duty-streak
 * purposes — all eight `on_*_leave` members of the
 * guard_movement_reports_movement_type_check constraint.
 *
 * NOT rest: `under_investigation`, `suspended`, and every AWOL type. Being
 * unavailable is not the same as resting, and crediting them would let a
 * suspended guard's next duty run start "bounded".
 */
export const REST_CREDITING_LEAVE_TYPES = [
  'on_201_completion_leave',
  'on_educational_leave',
  'on_emergency_leave',
  'on_maternity_leave',
  'on_paternity_leave',
  'on_sick_leave',
  'on_training_leave',
  'on_vacation_leave',
] as const

/** The two columns of `guard_movement_reports` the window is built from. */
export type LeaveMovement = {
  effective_date: string
  expected_return: string | null
}

/**
 * The exclusive end of the half-open window `[effective_date, windowEnd)` a
 * leave movement covers.
 *
 *   windowEnd = LEAST(expected_return, first duty day filed on/after effective_date)
 *
 * `null` means the leave is still genuinely open — no expected return AND not
 * one duty day filed since. That is the ONLY case that runs forever: a filed
 * duty day ends the leave on its own, because guards routinely resume filing
 * with no return-to-duty movement ever recorded (4 of the 6 guards found on
 * 2026-09-07 had none).
 *
 * @param dutyDates every `present` DTR work_date for this guard, ASCENDING.
 *   Must not be pre-filtered to a display window: the duty day that closes a
 *   leave is usually outside it.
 */
export function leaveWindowEnd(m: LeaveMovement, dutyDates: readonly string[]): string | null {
  const firstDutyDay = dutyDates.find((d) => d >= m.effective_date) ?? null
  if (m.expected_return && firstDutyDay) {
    // SQL LEAST(); ISO dates compare correctly as strings.
    return m.expected_return < firstDutyDay ? m.expected_return : firstDutyDay
  }
  // LEAST() ignores NULLs — null only when both bounds are missing.
  return m.expected_return ?? firstDutyDay
}

/**
 * Is `date` (YYYY-MM-DD) inside any of these leave windows?
 *
 * Callers must have already filtered `movements` to acknowledged rows whose
 * type is in {@link REST_CREDITING_LEAVE_TYPES} — this function does not know
 * about `review_status` or `movement_type`, matching the SQL, which filters
 * them in the CTE.
 */
export function isDateOnLeave(
  date: string,
  movements: readonly LeaveMovement[],
  dutyDates: readonly string[],
): boolean {
  return movements.some((m) => {
    if (date < m.effective_date) return false
    const end = leaveWindowEnd(m, dutyDates)
    return end === null || date < end
  })
}
