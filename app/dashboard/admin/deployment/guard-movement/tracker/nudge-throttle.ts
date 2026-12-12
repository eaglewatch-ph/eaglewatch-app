// Pure throttle for the "Nudge supervisor" action on overdue out-guards.
// Kept in its own module (no 'use server') so it can be unit-tested and
// imported by both the server action and any caller without server deps.

/** Minimum hours between nudges for the same overdue movement. */
export const NUDGE_THROTTLE_HOURS = 6

/**
 * True when a fresh nudge is allowed: never nudged before, or the last nudge is
 * older than `throttleHours`. PHT/UTC-agnostic — compares absolute instants.
 */
export function canNudge(
  lastNudgedAtISO: string | null,
  nowISO: string,
  throttleHours: number = NUDGE_THROTTLE_HOURS,
): boolean {
  if (!lastNudgedAtISO) return true
  const last = new Date(lastNudgedAtISO).getTime()
  const now = new Date(nowISO).getTime()
  if (Number.isNaN(last) || Number.isNaN(now)) return true
  return now - last >= throttleHours * 3_600_000
}
