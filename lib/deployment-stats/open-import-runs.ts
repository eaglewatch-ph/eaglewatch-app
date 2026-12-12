// lib/deployment-stats/open-import-runs.ts
//
// [X4] An import run that stays open. The weekly roster import is an owner-run script, not a scheduled job, so it
// has no cron heartbeat; instead the RPC `roster_import_open_runs()` (admin tier only, else no rows) lists the runs
// that have not finished, and a run IDLE for more than 6 h (the same idle rule `begin_roster_import_run()` closes a
// run under, [F3]) is surfaced on the dashboard and on the Cron health page.
//
// The app deploys BEFORE the migration is applied (D8): while the function does not exist the reader returns [] and
// stays quiet; any other failure returns [] with ONE constant console warning. Never a crash, never a guess.
// Pure helpers plus a thin reader. The caller passes `nowMs` (getRequestNow()); nothing here reads the clock.

import { MISSING_FUNCTION_CODES, hasCode } from './schema-errors'

/** A run idle for MORE than this is "stuck". 5 h 59 min is fine, 6 h 01 min is not. */
export const OPEN_RUN_IDLE_LIMIT_MS = 6 * 60 * 60 * 1000

/** Constant log message (CLAUDE.md log rule): the error object rides along as structured data. */
export const OPEN_RUNS_READ_FAILED = '[roster-import] open-runs read failed'

/** One open run as `roster_import_open_runs()` returns it. */
export type OpenImportRun = {
  /** The run id; the migration may name the column `run_id` or `id`, the reader keeps whichever it finds. */
  run_id: string | null
  started_at: string
  last_activity_at: string | null
  /** greatest(started_at, last_activity_at): when the run last showed any sign of life. */
  idle_since: string
}

/** How long the run has been idle at `nowMs`; 0 for an unreadable timestamp (never flagged on a guess). */
export function idleMs(run: Pick<OpenImportRun, 'idle_since'>, nowMs: number): number {
  const since = Date.parse(run.idle_since)
  return Number.isFinite(since) ? Math.max(0, nowMs - since) : 0
}

/** The runs idle for more than 6 h at `nowMs`, longest-idle first. */
export function staleOpenRuns(runs: readonly OpenImportRun[], nowMs: number): OpenImportRun[] {
  return runs
    .filter((r) => idleMs(r, nowMs) > OPEN_RUN_IDLE_LIMIT_MS)
    .sort((a, b) => idleMs(b, nowMs) - idleMs(a, nowMs))
}

/** "7 h" / "7 h 30 min" / "1 day 2 h". */
export function formatIdleDuration(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  const d = `${days} day${days === 1 ? '' : 's'}`
  if (days > 0) return hours > 0 ? `${d} ${hours} h` : d
  if (hours > 0) return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`
  return `${mins} min`
}

type RpcClient = { rpc(fn: string): PromiseLike<{ data: unknown; error: unknown }> }

/**
 * The open import runs, or [] when there are none, the function is not deployed yet, or the read failed. A missing
 * function is the expected pre-migration state and logs nothing; any other error logs OPEN_RUNS_READ_FAILED once.
 */
export async function readOpenImportRuns(supabase: unknown): Promise<OpenImportRun[]> {
  try {
    const { data, error } = await (supabase as RpcClient).rpc('roster_import_open_runs')
    if (error) {
      // log-args-ok: OPEN_RUNS_READ_FAILED is this module's constant '[roster-import] …' string (no free text).
      if (!hasCode(error, MISSING_FUNCTION_CODES)) console.warn(OPEN_RUNS_READ_FAILED, { error })
      return []
    }
    if (!Array.isArray(data)) return []
    const runs: OpenImportRun[] = []
    for (const r of data as Array<Record<string, unknown>>) {
      if (typeof r.started_at !== 'string') continue
      const idleSince =
        typeof r.idle_since === 'string' ? r.idle_since : typeof r.last_activity_at === 'string' ? r.last_activity_at : r.started_at
      runs.push({
        run_id: typeof r.run_id === 'string' ? r.run_id : typeof r.id === 'string' ? r.id : null,
        started_at: r.started_at,
        last_activity_at: typeof r.last_activity_at === 'string' ? r.last_activity_at : null,
        idle_since: idleSince,
      })
    }
    return runs
  } catch (error) {
    // log-args-ok: same constant as above.
    console.warn(OPEN_RUNS_READ_FAILED, { error })
    return []
  }
}
