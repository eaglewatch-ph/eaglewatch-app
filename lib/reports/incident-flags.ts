// lib/reports/incident-flags.ts
//
// Data-quality flags surfaced on incident rows. Pure — no clock of its own
// unless the caller omits `now`, so the rendering and the counting can share
// one instant instead of drifting by a few milliseconds.

/**
 * True when an incident claims to have happened in the future.
 *
 * Always a data-entry error: an incident is filed after it occurs. It matters
 * because the default order is newest-incident-first, so a mistyped date pins
 * the row to the top of Active Incidents indefinitely — and the guard who
 * filed it never sees the list, so nobody notices.
 *
 * Real example (2026-08-24): INC-2026-078 is dated 5 Sep 2026 but was filed
 * 7 Aug — almost certainly 08-05 typed as 09-05.
 *
 * Unparseable input is NOT flagged: "no date we can read" is a different
 * problem from "a date in the future", and claiming the latter would be wrong.
 */
export function isFutureDated(iso: string | null | undefined, now: number): boolean {
  if (!iso) return false
  const t = Date.parse(iso)
  return Number.isFinite(t) && t > now
}
