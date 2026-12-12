// lib/cron-health/pgcron.ts
//
// Pure summarizer for a pg_cron job's recent runs (rows from cron.job_run_details
// via the get_cron_job_recent_runs RPC), including the run durations the RPC
// computes in SQL. Feeds the SAME assessCronHealth as the heartbeat path — see
// read.ts. No I/O here; fully unit-tested (pgcron.test.ts).

import { medianDurationMs } from './duration'

export type PgCronRunRow = {
  status: string | null
  start_time: string | null
  end_time: string | null
  return_message: string | null
  /** Computed by the RPC as end_time - start_time; null for in-flight rows. */
  duration_ms?: number | null
}

/** pg_cron records 'succeeded' on the happy path; 'starting' / 'running' are
 *  in-flight (not failures). Anything else (failed / timeout / aborted / …) is a
 *  failure. Mirrors the page's isFailure(). */
export function isPgCronFailure(status: string | null): boolean {
  if (!status) return false
  const s = status.toLowerCase()
  if (s === 'succeeded' || s === 'starting' || s === 'running') return false
  return true
}

export type PgCronSummary = {
  lastCronAtMs: number | null // start_time of the newest row (job DID run)
  lastSuccessAtMs: number | null // start_time of the newest 'succeeded' row
  consecutiveFailures: number // leading failures, stop at first non-failure
  lastStatus: string | null // newest row's status
  lastError: string | null // return_message of the newest failed row
  lastDurationMs: number | null // newest row's duration (null if in-flight/unknown)
  baselineDurationMs: number | null // median of OLDER succeeded runs (rows[1..])
  /** Start-end window of the newest SUCCEEDED run with both times (an in-flight run has no end): a run result counts only inside it. */
  lastSucceededWindow: { startMs: number; endMs: number } | null
}

function toMs(iso: string | null): number | null {
  if (!iso) return null
  const p = Date.parse(iso)
  return Number.isFinite(p) ? p : null
}

/** Summarize recent runs (newest-first) into the shape assessCronHealth needs.
 *  Empty rows ⇒ all null / 0 ⇒ assessCronHealth returns 'ok' (parity with the
 *  heartbeat "never ran" case). */
export function summarizePgCronRuns(rows: PgCronRunRow[]): PgCronSummary {
  if (rows.length === 0) {
    return {
      lastCronAtMs: null, lastSuccessAtMs: null, consecutiveFailures: 0, lastStatus: null, lastError: null,
      lastDurationMs: null, baselineDurationMs: null, lastSucceededWindow: null,
    }
  }

  const lastCronAtMs = toMs(rows[0].start_time)
  const lastStatus = rows[0].status ?? null

  // Leading consecutive failures — stop at the first non-failure (succeeded OR in-flight).
  let consecutiveFailures = 0
  for (const r of rows) {
    if (isPgCronFailure(r.status)) consecutiveFailures++
    else break
  }

  // Newest failed row's message (rows are newest-first).
  const firstFailed = rows.find((r) => isPgCronFailure(r.status))
  const lastError = firstFailed?.return_message ? String(firstFailed.return_message) : null

  // Newest succeeded row's start_time.
  const firstSucceeded = rows.find((r) => (r.status ?? '').toLowerCase() === 'succeeded')
  const lastSuccessAtMs = firstSucceeded ? toMs(firstSucceeded.start_time) : null

  const lastDurationMs = typeof rows[0].duration_ms === 'number' ? rows[0].duration_ms : null

  // Baseline = median of the OLDER succeeded runs — the newest run is excluded
  // so it can't poison its own comparison baseline.
  const baselineDurationMs = medianDurationMs(
    rows.slice(1)
      .filter((r) => (r.status ?? '').toLowerCase() === 'succeeded' && typeof r.duration_ms === 'number')
      .map((r) => r.duration_ms as number),
  )

  const winStart = toMs(firstSucceeded?.start_time ?? null)
  const winEnd = toMs(firstSucceeded?.end_time ?? null)
  const lastSucceededWindow = winStart != null && winEnd != null ? { startMs: winStart, endMs: winEnd } : null

  return {
    lastCronAtMs, lastSuccessAtMs, consecutiveFailures, lastStatus, lastError,
    lastDurationMs, baselineDurationMs, lastSucceededWindow,
  }
}
