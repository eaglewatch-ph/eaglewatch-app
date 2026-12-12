// lib/dtr/hours.ts
//
// One rule for "how many hours does this DTR cell contribute to a total?".
//
// A `dtr_entries` row carries two hour columns that intentionally disagree:
//   hours_worked   — clock time derived from the sound-off pair (raw)
//   hours_rendered — credited / prescribed hours (corrected)
// The `mismatch` flag (migration 022) keys on the gap between them, so they
// must NOT be collapsed into each other.
//
// The trap this module closes: a status meaning "no duty rendered" can still
// leave a stale `hours_worked` behind. `editDtrEntry` used to clear only
// `hours_rendered` when a supervisor flipped a Present cell to Day-off, so
// callers reading `hours_rendered ?? hours_worked` billed a full shift for a
// day-off while the cell itself rendered "D" from `status` — the grid and its
// own row total disagreed (Ayala East Gallery, 2026-08-05: 72 hrs shown for
// five 12-hour shifts).
//
// Status is the authority on whether hours count. Ask this module; never read
// the two columns directly to build a total.

/**
 * Statuses that mean the guard rendered no duty. These never contribute hours,
 * whatever the hour columns happen to hold.
 *
 * This is now the exact complement of `present` within the CHECK vocabulary:
 * present / absent / day_off / leave. `holiday` used to be the fifth member
 * and was deliberately left OUT of this set — a holiday row carrying hours
 * meant the guard worked the holiday, which is billable. That exclusion was
 * the visible half of a contradiction: the streak rule
 * (`duty_streak_is_bounded()`) simultaneously counted the same row as REST.
 * One row cannot be both billable duty and a rest day, so the status was
 * retired (migration 20260907220000) rather than reconciled. A guard who works
 * a public holiday is simply `present`; the app no longer tracks holidays at all.
 */
export const NON_WORKING_DTR_STATUSES: ReadonlySet<string> = new Set([
  'day_off',
  'absent',
  'leave',
])

export type DtrHoursRow = {
  status: string | null
  hours_rendered: number | string | null
  hours_worked: number | string | null
}

/** True when the status means "no duty rendered" (day-off, absent, leave). */
export function isNonWorkingStatus(status: string | null | undefined): boolean {
  return !!status && NON_WORKING_DTR_STATUSES.has(status)
}

/**
 * Hours this DTR row contributes to a manhour total.
 *
 * Returns 0 for any non-working status, so a stale `hours_worked` on a
 * day-off / absent / leave cell can never be billed.
 */
export function dtrEntryHours(e: DtrHoursRow): number {
  if (isNonWorkingStatus(e.status)) return 0
  const raw = e.hours_rendered ?? e.hours_worked
  if (raw == null) return 0
  // PostgREST serialises `numeric` as a JSON number, but a raw SQL path can
  // hand back a string ("12.00") — coerce so a total never string-concatenates.
  const n = typeof raw === 'string' ? parseFloat(raw) : raw
  return Number.isFinite(n) ? n : 0
}
