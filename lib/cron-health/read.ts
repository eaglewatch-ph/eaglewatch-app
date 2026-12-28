import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { MONITORED_CRONS } from './registry'
import type { CronHealthReport, MonitoredCron } from './types'
import { assessCronHealth } from './assess'
import { parseStaleHours, parseFailStreak } from './settings'
import { summarizePgCronRuns, type PgCronRunRow, type PgCronSummary } from './pgcron'
import { isSlowRun } from './duration'
import { readBacklog, type BacklogRead } from './backlog'
import { isMissingObjectCode } from './db-error'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { createAdminClient } from '@/lib/supabase/admin'
import { partialFailureOf, partialFailureTextFor, runResultRange, RUN_RESULT_READ_LIMIT, type PartialFailure, type RunResultRow } from './run-result'

/** Read every monitored cron's recorded state + thresholds and compute a health
 *  report for each. One app_settings round-trip for all keys; pg_cron crons also
 *  read their run history via the get_cron_job_recent_runs RPC (parallel, bounded).
 *
 *  The client is polymorphic: the watchdog passes the service-role client; the
 *  anomaly card + page pass the cookie (admin) client. The dual-gated RPC admits
 *  both. */
export async function readCronHealth(supabase: SupabaseClient): Promise<CronHealthReport[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  // enabledKey / channelsKey / audienceKey deliberately NOT fetched — buildReport
  // never uses them (the watchdog re-reads them in its own per-cron read). #574 cleanup.
  const allKeys = MONITORED_CRONS.flatMap((c) => {
    const base = [c.staleHoursKey, c.failStreakKey, c.firstSeenAtKey]
    return c.mode === 'heartbeat'
      ? [...base, c.heartbeatKey, c.statusKey, c.errorKey, c.failCountKey, c.lastSuccessKey, c.durationKey, c.durationBaselineKey]
      : base
  })
  // Chunked (~9 keys/cron × 30+ crons blows past the URL-length danger zone —
  // CLAUDE.md hard rule). THROW on a select error: proceeding with an empty
  // map would report the whole fleet 'ok' — a monitoring blackout that looks
  // healthy, the exact blind spot this spine exists to close.
  const settingRows = await selectInChunks<{ key: string; value: string }>(allKeys, async (chunk) => {
    const { data, error } = await sb.from('app_settings').select('key, value').in('key', chunk)
    if (error) throw new Error(`cron-health settings read failed: ${error.message}`)
    return { data }
  })
  const map = new Map<string, string>(settingRows.map((r) => [r.key, r.value]))

  // pg_cron crons: read run history + presence in parallel (bounded). A per-cron
  // RPC failure degrades to an empty summary ⇒ 'ok', and scheduled=null (fail-open —
  // never a false `missing`).
  const pgSummaries = new Map<string, PgCronSummary>()
  const pgScheduled = new Map<string, boolean | null>()
  await Promise.all(
    MONITORED_CRONS.map(async (c) => {
      if (c.mode !== 'pg_cron') return
      // Fetch both RPCs independently: a client-level throw on one (network abort)
      // must not discard the other's already-fetched result (Promise.all would
      // reject the pair and blank both). allSettled never rejects.
      const [runsRes, metaRes] = await Promise.allSettled([
        sb.rpc('get_cron_job_recent_runs', { p_jobname: c.jobName, p_limit: 25 }),
        sb.rpc('get_cron_job_meta', { p_jobname: c.jobName }),
      ])

      if (runsRes.status === 'fulfilled') {
        const { data: runs, error: rpcErr } = runsRes.value
        if (rpcErr) console.warn('[cron-health] get_cron_job_recent_runs failed', { cronKey: c.key, error: rpcErr })
        pgSummaries.set(c.key, summarizePgCronRuns((runs ?? []) as PgCronRunRow[]))
      } else {
        console.warn('[cron-health] get_cron_job_recent_runs threw for', c.key, runsRes.reason)
        pgSummaries.set(c.key, summarizePgCronRuns([]))
      }

      if (metaRes.status === 'fulfilled') {
        const { data: meta, error: metaErr } = metaRes.value
        if (metaErr) {
          console.warn('[cron-health] get_cron_job_meta failed', { cronKey: c.key, error: metaErr })
          pgScheduled.set(c.key, null) // fail-open
        } else {
          // meta is a one-row table: [{ present, active, schedule }]. present=false ⇒
          // absent/unscheduled ⇒ scheduled=false. Missing row ⇒ null (fail-open).
          const row = Array.isArray(meta) ? meta[0] : meta
          pgScheduled.set(c.key, row ? (row.present ? !!row.active : false) : null)
        }
      } else {
        console.warn('[cron-health] get_cron_job_meta threw for', c.key, metaRes.reason)
        pgScheduled.set(c.key, null) // fail-open
      }
    }),
  )

  const { results: runResults, unreadable: runResultsUnreadable } = await readRunResults(pgSummaries)
  // Row-level backlog (D4): only entries that declare one, read through the service-role client (the RPCs are service-role only). readBacklog never throws, so this can never fail the page.
  // Read BEFORE the reports are built: a stuck queue (EW #70) feeds the same partial-failure path as a run result, so it decides the verdict, not only the Detail text.
  const backlogs = new Map<string, BacklogRead>()
  await Promise.all(MONITORED_CRONS.map(async (c) => {
    if (c.backlog) backlogs.set(c.key, await readBacklog(c.backlog))
  }))
  const nowMs = Date.now()
  const reports = MONITORED_CRONS.map((c) => buildReport(c, map, pgSummaries, pgScheduled, nowMs, runResults, backlogs.get(c.key)?.stuck ?? null, backlogs.get(c.key)?.unreadable === true, runResultsUnreadable))
  for (const r of reports) {
    const b = backlogs.get(r.cron.key)
    if (b?.suffix) r.detail = `${r.detail} ${b.suffix}`
  }
  return reports
}

const RUN_RESULT_COLUMNS = 'job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate'

/** The run results of the pg_cron jobs that write one, keyed by job name. Two sources, unioned per job (#2063):
 *  (a) public.cron_run_result_history (one row PER RUN): the rows whose run start lies in the newest succeeded pg_cron run's window (plus slack) AND that
 *      report errors, newest first, at most RUN_RESULT_READ_LIMIT. Reading by the window and only failing rows (a clean row never decides, R1-B1/R2-B1)
 *      means any number of manual calls, before, after or overlapping the scheduled run, can never push a failing row out of the read; the read is
 *      ordered and limited (no 1000-row cut).
 *  (b) public.cron_run_results: the job's single latest-call row (PK job_name). It is what a run that started BEFORE the history migration left, and what any
 *      call still writes first; the window rule in partialFailureOf decides whether it counts.
 *  Service-role client (neither table admits a session role). Fail-open per source: a read error or a missing table drops that source only, a job without a
 *  succeeded window is not read at all, and the job is assessed as before. Never throws; constant logs.
 *  `unreadable` names the jobs (by job name) whose read FAILED (an error or a throw, not "no rows" and not a missing table): their absence of a partial failure proves nothing,
 *  so the watchdog holds an open episode for them. */
async function readRunResults(pg: Map<string, PgCronSummary>): Promise<{ results: Map<string, RunResultRow[]>; unreadable: Set<string> }> {
  const out = new Map<string, RunResultRow[]>()
  const unreadable = new Set<string>()
  const jobs = MONITORED_CRONS.flatMap((c) => {
    if (c.mode !== 'pg_cron' || !c.runResult) return []
    const window = pg.get(c.key)?.lastSucceededWindow ?? null
    return window ? [{ jobName: c.jobName, range: runResultRange(window) }] : []
  })
  if (jobs.length === 0) return { results: out, unreadable }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    await Promise.all(jobs.map(async ({ jobName, range }) => {
      let failed = false
      const history = async (): Promise<RunResultRow[] | null> => {
        try {
          const { data, error } = await admin
            .from('cron_run_result_history')
            .select(RUN_RESULT_COLUMNS)
            .eq('job_name', jobName)
            .gte('run_started_at', range.from)
            .lte('run_started_at', range.to)
            .gt('errors', 0)
            .order('run_started_at', { ascending: false })
            .limit(RUN_RESULT_READ_LIMIT)
          if (error) {
            if (!isMissingObjectCode(error)) failed = true
            console.warn('[cron-health] cron_run_result_history read failed; its partial failures are not reported')
            return null
          }
          return (data ?? []) as RunResultRow[]
        } catch {
          failed = true
          console.warn('[cron-health] cron_run_result_history read threw; its partial failures are not reported')
          return null
        }
      }
      const latest = async (): Promise<RunResultRow[] | null> => {
        try {
          const { data, error } = await admin.from('cron_run_results').select(RUN_RESULT_COLUMNS).eq('job_name', jobName).maybeSingle()
          if (error) {
            if (!isMissingObjectCode(error)) failed = true
            console.warn('[cron-health] cron_run_results read failed; its partial failure is not reported')
            return null
          }
          return data ? [data as RunResultRow] : []
        } catch {
          failed = true
          console.warn('[cron-health] cron_run_results read threw; its partial failure is not reported')
          return null
        }
      }
      const [fromHistory, fromLatest] = await Promise.all([history(), latest()])
      if (failed) unreadable.add(jobName)
      if (fromHistory === null && fromLatest === null) return
      out.set(jobName, [...(fromHistory ?? []), ...(fromLatest ?? [])])
    }))
  } catch {
    for (const { jobName } of jobs) unreadable.add(jobName)
    console.warn('[cron-health] run result read threw; partial failures are not reported')
  }
  return { results: out, unreadable }
}

function buildReport(
  c: MonitoredCron,
  map: Map<string, string>,
  pg: Map<string, PgCronSummary>,
  pgScheduled: Map<string, boolean | null>,
  nowMs: number,
  runResults: Map<string, RunResultRow[]> = new Map(),
  backlogStuck: PartialFailure | null = null,
  backlogUnreadable = false,
  runResultsUnreadable: Set<string> = new Set(),
): CronHealthReport {
  const staleHours = parseStaleHours(map.get(c.staleHoursKey), c.defaultStaleHours)
  const failStreak = parseFailStreak(map.get(c.failStreakKey), c.defaultFailStreak)

  const firstSeenRaw = map.get(c.firstSeenAtKey)
  const firstSeenParsed = firstSeenRaw ? Date.parse(firstSeenRaw) : NaN
  const firstSeenAtMs = Number.isFinite(firstSeenParsed) ? firstSeenParsed : null
  const scheduled: boolean | null = c.mode === 'pg_cron' ? (pgScheduled.get(c.key) ?? null) : null

  let lastCronAt: string | null
  let lastCronAtMs: number | null
  let lastSuccessAt: string | null
  let lastStatus: string | null
  let lastError: string | null
  let consecutiveFailures: number
  let lastDurationMs: number | null
  let durationBaselineMs: number | null
  let partialFailure: PartialFailure | null = null
  let causeUnreadable = false

  if (c.mode === 'heartbeat') {
    lastCronAt = map.get(c.heartbeatKey) ?? null
    lastSuccessAt = map.get(c.lastSuccessKey) ?? null
    lastStatus = map.get(c.statusKey) ?? null
    lastError = map.get(c.errorKey) || null
    const cfRaw = Number(map.get(c.failCountKey))
    consecutiveFailures = Number.isFinite(cfRaw) ? cfRaw : 0
    const parsed = lastCronAt ? Date.parse(lastCronAt) : NaN
    lastCronAtMs = Number.isFinite(parsed) ? parsed : null
    const durRaw = Number(map.get(c.durationKey))
    lastDurationMs = Number.isFinite(durRaw) && durRaw >= 0 ? durRaw : null
    const baseRaw = Number(map.get(c.durationBaselineKey))
    durationBaselineMs = Number.isFinite(baseRaw) && baseRaw > 0 ? baseRaw : null
  } else {
    const s = pg.get(c.key) ?? summarizePgCronRuns([])
    lastCronAtMs = s.lastCronAtMs
    lastCronAt = s.lastCronAtMs != null ? new Date(s.lastCronAtMs).toISOString() : null
    lastSuccessAt = s.lastSuccessAtMs != null ? new Date(s.lastSuccessAtMs).toISOString() : null
    lastStatus = s.lastStatus
    lastError = s.lastError
    consecutiveFailures = s.consecutiveFailures
    lastDurationMs = s.lastDurationMs
    durationBaselineMs = s.baselineDurationMs
    if (c.runResult) {
      partialFailure = partialFailureOf(runResults.get(c.jobName), s.lastSucceededWindow)
      if (runResultsUnreadable.has(c.jobName)) causeUnreadable = true
    }
  }
  // only a backlog that can report stuck (the DTR flag queue) can cause the verdict; the renewal-scans count is informational, so its unreadable count must not hold an episode
  if (c.backlog === 'dtr-flags-queue' && backlogUnreadable) causeUnreadable = true

  // a stuck backlog counts like a partial failure of the newest run (a run result, when it reported one, keeps its own wording)
  if (backlogStuck && !partialFailure) partialFailure = backlogStuck

  const degraded = c.mode === 'heartbeat' && lastStatus === 'degraded'
  const verdict = assessCronHealth({ nowMs, lastCronAtMs, consecutiveFailures, staleHours, failStreak, firstSeenAtMs, scheduled, degraded, partialFailure: partialFailure != null })
  const slow = isSlowRun(lastDurationMs, durationBaselineMs)

  let detail = 'Healthy'
  if (verdict === 'failing' && partialFailure && consecutiveFailures < failStreak) {
    detail = partialFailureTextFor(c, partialFailure)
  } else if (verdict === 'failing') {
    detail = `${consecutiveFailures} consecutive failure${consecutiveFailures === 1 ? '' : 's'}`
    if (lastError) detail += ` — ${lastError}`
  } else if (verdict === 'stale') {
    const hours = lastCronAtMs != null ? Math.floor((nowMs - lastCronAtMs) / 3600_000) : null
    detail = hours != null ? `No run in ${hours}h (threshold ${staleHours}h)` : `No recent run (threshold ${staleHours}h)`
  } else if (verdict === 'missing') {
    detail = scheduled === false
      ? 'Disabled or unscheduled in pg_cron — it will not run.'
      : 'No recorded runs since it was added — check its schedule and route/job.'
  } else if (verdict === 'degraded') {
    detail = lastError || 'Last run completed with issues'
  }

  return { cron: c, verdict, lastCronAt, lastSuccessAt, lastStatus, lastError, consecutiveFailures, staleHours, failStreak, scheduled, detail, lastDurationMs, slow, partialFailure, causeUnreadable }
}
