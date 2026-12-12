// lib/cron-health/run-result.ts
//
// The nightly borrowed auto-return writes its own result whether or not its notices can be sent, so a run that caught per-guard errors (pg_cron records it as
// SUCCEEDED) is still seen: public.cron_run_results (#1998, the latest call, one row per job) and public.cron_run_result_history (#2063, one row per run).
// Pure helpers: no I/O (read.ts reads the tables).

import type { MonitoredCron } from './types'

export type RunResultRow = {
  job_name: string
  run_started_at: string | null
  run_finished_at: string | null
  returned: number | string | null
  skipped: number | string | null
  errors: number | string | null
  first_sqlstate: string | null
}

export type PartialFailure = { errors: number; firstSqlstate: string | null }

/** pg_cron stamps start_time before the job's transaction starts and end_time after it commits; a little slack covers clock rounding. */
export const WINDOW_SLACK_MS = 2000

/** How many rows one read of a window asks for. A window holds one scheduled run's history row; the rest is headroom, never a count to page through. */
export const RUN_RESULT_READ_LIMIT = 20

/** The `run_started_at` range (ISO, inclusive) a run result must lie in to belong to a pg_cron run window: the window plus the slack. */
export function runResultRange(window: { startMs: number; endMs: number }): { from: string; to: string } {
  return { from: new Date(window.startMs - WINDOW_SLACK_MS).toISOString(), to: new Date(window.endMs + WINDOW_SLACK_MS).toISOString() }
}

/**
 * The partial failure a run result reports, or null. `rows` is the union of the history rows (one row PER RUN, #2063: a manual call has its own row and
 * never replaces the scheduled run's) and the job's single latest-call cron_run_results row (a run that started before the history existed). Only a row written by the NEWEST SUCCEEDED pg_cron run counts: its `run_started_at` (the transaction start of
 * that run) must lie inside that run's start-end window. Two rows inside ONE window can only mean a manual call that overlapped the scheduled run,
 * and a clean row must never hide the failing one, so among the in-window rows the NEWEST ROW WITH errors > 0 is reported (none failing: null). A manual mid-day call (outside every
 * window, whatever its number or order), a result of an older run, an unparsable row or no succeeded run at all is ignored (fail-open:
 * nothing is reported, as before this existed). One row (the old shape) is accepted as an array of one.
 */
export function partialFailureOf(
  rows: RunResultRow | RunResultRow[] | null | undefined,
  window: { startMs: number; endMs: number } | null,
): PartialFailure | null {
  if (!rows || !window) return null
  let failing: RunResultRow | null = null
  let failingMs = -Infinity
  let errors = 0
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    const startedMs = row?.run_started_at ? Date.parse(row.run_started_at) : NaN
    if (!Number.isFinite(startedMs)) continue
    if (startedMs < window.startMs - WINDOW_SLACK_MS || startedMs > window.endMs + WINDOW_SLACK_MS) continue
    const n = Number(row.errors)
    if (!Number.isFinite(n) || n <= 0) continue
    if (startedMs > failingMs) { failing = row; failingMs = startedMs; errors = n }
  }
  if (!failing) return null
  return { errors, firstSqlstate: failing.first_sqlstate ? String(failing.first_sqlstate) : null }
}

/** The wording for a cron's partial failure: its own hook (PgCronCron.runResultText), else the generic guard text. */
export function partialFailureTextFor(cron: MonitoredCron, p: PartialFailure): string {
  return (cron.mode === 'pg_cron' ? cron.runResultText : undefined)?.(p) ?? partialFailureText(p)
}

/** "N guard(s) failed and were left for tomorrow (first error code X)". The code is a SQLSTATE, never free text. */
export function partialFailureText(p: PartialFailure): string {
  return `${p.errors} guard${p.errors === 1 ? '' : 's'} failed and ${p.errors === 1 ? 'was' : 'were'} left for tomorrow${p.firstSqlstate ? ` (first error code ${p.firstSqlstate})` : ''}`
}
