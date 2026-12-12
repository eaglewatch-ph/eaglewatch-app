// Micro-shift detection — the UI escape valve from the 2026-07-02
// soundoff-dayoff-followups design (PR B item 3).
//
// Guards sometimes mis-tap Start of Duty then immediately file End of Duty,
// creating a 1-2 minute "worked shift" that (by worked-beats-day-off
// precedence, see actions.ts's day_off submit block) poisons the whole day —
// it silently blocks a legitimate Day-Off later and pays a phantom shift.
// Real shifts run for hours; a same-guard End within a few minutes of its own
// Start is almost always a mis-tap, not a genuine shift.
//
// This is a UI-layer confirm dialog, NOT a DB minimum-duration rule — a guard
// can still legitimately confirm a very short shift (e.g. sent home right
// after arriving), so we ask rather than block.
export const MICRO_SHIFT_CONFIRM_MINUTES = 15

/**
 * Minutes elapsed between `startIso` and `nowMs`, floored. Returns a
 * (possibly negative, if the clock is skewed) integer number of minutes.
 * Never throws — an unparseable `startIso` yields NaN, which callers must
 * treat as "not a micro-shift" (see isMicroShiftEnd).
 */
export function minutesSinceStart(startIso: string, nowMs: number): number {
  const startMs = new Date(startIso).getTime()
  if (Number.isNaN(startMs)) return NaN
  return Math.floor((nowMs - startMs) / 60000)
}

/**
 * True when an End of Duty filed at `nowMs` would close its Start within
 * `thresholdMinutes` of that Start. Bad/unparseable `startIso` never blocks
 * on bad data — it returns false rather than throwing or false-positiving.
 */
export function isMicroShiftEnd(
  startIso: string,
  nowMs: number,
  thresholdMinutes: number = MICRO_SHIFT_CONFIRM_MINUTES,
): boolean {
  const minutes = minutesSinceStart(startIso, nowMs)
  if (Number.isNaN(minutes)) return false
  return minutes < thresholdMinutes
}
