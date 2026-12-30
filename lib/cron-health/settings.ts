// Pure threshold parsers for cron-health alerting. No server-only deps so the
// settings UI + tests can import them freely. Mirrors lib/ddo/settings.ts style.

export const DEFAULT_STALE_HOURS = 30
export const DEFAULT_FAIL_STREAK = 2
/** Upper bound for a stale window (hours). Monthly jobs default to 774h (31 days
 *  + 30h) so this must sit above that; 800 ≈ 33 days. */
export const MAX_STALE_HOURS = 800
/** The upper bound was 400h before the monthly jobs got their 774h default. */
const OLD_MAX_STALE_HOURS = 400

/** The lowest stale window parseStaleHours keeps for a job with this registry
 *  default. Shared with the settings form so it warns about exactly what the
 *  server replaces. */
export function minStaleHours(fallback: number): number {
  return fallback > OLD_MAX_STALE_HOURS ? OLD_MAX_STALE_HOURS + 1 : 1
}

/** Coerce a raw app_settings value to a stale window in hours (1–800). The
 *  fallback is the cron's registry default (cadence-aware), not the global.
 *  A job whose default is above 400h also gets the fallback for any value
 *  <= 400: that is a leftover of the old default/limit (a saved row, or a
 *  settings form left open) and can only raise false "overdue" alerts. */
export function parseStaleHours(raw: string | null | undefined, fallback: number = DEFAULT_STALE_HOURS): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const r = Math.round(n)
  return r >= minStaleHours(fallback) && r <= MAX_STALE_HOURS ? r : fallback
}

/** Coerce a raw app_settings value to a consecutive-failure threshold (1–10). */
export function parseFailStreak(raw: string | null | undefined, fallback: number = DEFAULT_FAIL_STREAK): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const r = Math.round(n)
  return r >= 1 && r <= 10 ? r : fallback
}

export const DEFAULT_RETENTION_DAYS = 30
export const MIN_RETENTION_DAYS = 8    // floor: must exceed the longest monitored cadence (weekly = 8d)
export const MAX_RETENTION_DAYS = 365

/** Coerce a raw app_settings value to the cron-run-history retention window in
 *  days, clamped to [8, 365]. Mirrors the SQL clamp in prune_cron_run_details(). */
export function parseRetentionDays(raw: string | null | undefined, fallback: number = DEFAULT_RETENTION_DAYS): number {
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const r = Math.round(n)
  if (r < MIN_RETENTION_DAYS) return MIN_RETENTION_DAYS
  if (r > MAX_RETENTION_DAYS) return MAX_RETENTION_DAYS
  return r
}

export const MAX_SNOOZE_HOURS = 168 // one week

/** True when a stored snooze-until ISO timestamp is strictly in the future.
 *  Blank / absent / unparseable / past ⇒ not snoozed (fail-open to alerting). */
export function isSnoozedUntil(raw: string | null | undefined, nowMs: number): boolean {
  if (!raw) return false
  const t = Date.parse(raw)
  return Number.isFinite(t) && t > nowMs
}

/** Clamp a requested snooze duration to 1–168h. 0 / negative / non-finite ⇒
 *  null, which callers treat as "clear the snooze". */
export function parseSnoozeHours(n: number): number | null {
  if (!Number.isFinite(n)) return null
  const r = Math.round(n)
  if (r < 1) return null
  return Math.min(r, MAX_SNOOZE_HOURS)
}

/** Global (NOT per-cron) escalation window: an unacknowledged cron.health_alert
 *  inbox row older than this many hours triggers ONE cron.health_escalation.
 *  Kill switch = the escalation kind's registry `enabled` flag, not this value. */
export const ESCALATION_HOURS_KEY = 'cron.health.escalation_hours'
export const DEFAULT_ESCALATION_HOURS = 6
export const MIN_ESCALATION_HOURS = 1
export const MAX_ESCALATION_HOURS = 168 // one week

/** Coerce a raw app_settings value to the escalation window in hours,
 *  clamped to [1, 168]. Blank/absent/garbage ⇒ fallback (mirrors
 *  parseRetentionDays, its UI sibling field). */
export function parseEscalationHours(raw: string | null | undefined, fallback: number = DEFAULT_ESCALATION_HOURS): number {
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const r = Math.round(n)
  if (r < MIN_ESCALATION_HOURS) return MIN_ESCALATION_HOURS
  if (r > MAX_ESCALATION_HOURS) return MAX_ESCALATION_HOURS
  return r
}
