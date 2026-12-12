// lib/cron-health/duration.ts
//
// Pure run-duration helpers for the cron-health spine (item 7, PR2). No I/O.
// Heartbeat crons: withCronHealth stamps last_duration_ms; the baseline is an
// EMA persisted in app_settings (recordCronOutcome), which deliberately SKIPS
// folding in a run that is itself slow — otherwise the EMA absorbs the spike
// and the read-time 10x comparison never trips. pg_cron crons: duration_ms
// comes straight from get_cron_job_recent_runs; the baseline is the median of
// the OLDER succeeded runs (no stored state).

/** A run this many times slower than its baseline is flagged. */
export const SLOWDOWN_FACTOR = 10
/** ...but never below this absolute floor (ms-scale noise is meaningless). */
export const MIN_SLOWDOWN_MS = 30_000
/** EMA weight of the newest run in the heartbeat baseline. */
export const BASELINE_ALPHA = 0.2

/** Fold a run into the EMA baseline. First observation seeds it. */
export function nextDurationBaseline(prevMs: number | null, lastMs: number): number {
  if (prevMs == null || !Number.isFinite(prevMs)) return Math.round(lastMs)
  return Math.round(prevMs * (1 - BASELINE_ALPHA) + lastMs * BASELINE_ALPHA)
}

/** True when the last run took ≥ SLOWDOWN_FACTOR × its baseline AND is over
 *  the absolute floor. Null/zero inputs never flag (fail-quiet). */
export function isSlowRun(lastMs: number | null, baselineMs: number | null): boolean {
  if (lastMs == null || baselineMs == null || baselineMs <= 0) return false
  return lastMs >= MIN_SLOWDOWN_MS && lastMs >= SLOWDOWN_FACTOR * baselineMs
}

/** Median of a list of durations; null when empty. */
export function medianDurationMs(values: number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

/** Compact human duration: 850ms / 12s / 3m 20s. '—' for unknown. */
export function formatDurationMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`
}
