// lib/notifications/coverage-window.ts
// Pure: is a DAR supervisor coverage row in force on a PHT day? The rule notifySupervisors (supervisor-notify.ts), resolve-audience.ts
// and lib/deployment-soundoff/notifications.ts apply as a database filter (`revoked_at IS NULL AND covering_from <= today AND
// covering_until >= today`), written once for callers that judge ONE person's rows in code (the scan-history access check, the
// doc201 reminder sweep). `covering_from` / `covering_until` are `date` columns holding PHT calendar days, so `today` must be a PHT
// day key too (getRequestTodayPHT / todayPHT, invariant #5): both ends are INCLUSIVE, the day after `covering_until` is out.
// Fail closed: a bound or `today` that is not a plain YYYY-MM-DD key ('-infinity', a BC date) is never in force, though a string compare would call it so.
// isDayKey is that rule, shared with the grant write path so a window the app would deny can never be saved.

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/

/** The one day-key rule for a coverage bound: a plain YYYY-MM-DD string (the write path, lib/dar-coverage-cap.ts, refuses anything else). */
export function isDayKey(d: string): boolean {
  return DAY_KEY.test(d)
}

export type CoverageWindow = {
  covering_from: string | null
  covering_until: string | null
  revoked_at: string | null
}

export function isCoverageActiveOn(row: CoverageWindow | null | undefined, today: string): boolean {
  if (!row || row.revoked_at != null) return false
  if (!row.covering_from || !row.covering_until) return false
  if (![row.covering_from, row.covering_until, today].every(isDayKey)) return false
  return row.covering_from <= today && today <= row.covering_until
}
