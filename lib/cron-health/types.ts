// Shared types for the reusable cron-health spine. Pure data shapes only.

import type { PartialFailure } from './run-result'

/** Health verdict for a single monitored cron. `degraded` = the last run
 *  completed but self-reported partial failure (reserved `degraded: true`
 *  payload key) — NON-PAGING: amber badge + anomaly warn only. */
export type CronVerdict = 'ok' | 'degraded' | 'stale' | 'failing' | 'missing'

/** Input to the pure health assessor. All time is epoch-ms; thresholds are
 *  pre-resolved (defaults applied by the settings parsers). */
export type AssessInput = {
  nowMs: number
  lastCronAtMs: number | null // last INVOCATION (heartbeat); null = never run
  consecutiveFailures: number
  staleHours: number
  failStreak: number
  /** When the watchdog first observed this cron (epoch-ms). null = not yet
   *  stamped ⇒ never-ran stays `ok` (safe). Drives the `missing` grace window. */
  firstSeenAtMs?: number | null
  /** pg_cron authoritative presence: true=scheduled+active, false=absent/disabled,
   *  null=unknown (heartbeat crons, or the meta RPC failed ⇒ fail-open). */
  scheduled?: boolean | null
  /** Last run self-reported partial failure (heartbeat statusKey='degraded').
   *  Weakest non-ok signal: missing/failing/stale all beat it. */
  degraded?: boolean
  /** The newest succeeded run caught per-guard errors and reported them in its own run result (borrowed auto-return, #1998). pg_cron
   *  recorded that run as succeeded, so this is the only signal; it pages as `failing` (a `degraded` verdict never pages). */
  partialFailure?: boolean
}

/** Persisted dedup state. Deliberately NOT CronVerdict: `degraded` never
 *  pages, so it is never persisted as an episode (watchdog maps it to 'ok'). */
export type AlertState = 'ok' | 'stale' | 'failing' | 'missing'
export type AlertAction = 'fire' | 'clear' | 'none'

/** How the spine learns a cron's run history. */
export type CronMode = 'heartbeat' | 'pg_cron'

/** The row-level backlog reads a registry entry can declare (see BaseCron.backlog and lib/cron-health/backlog.ts). */
export type BacklogKind = 'renewal-scans' | 'dtr-flags-queue' | 'seven-day-no-sa'

/** Fields common to every monitored cron. All app_settings key names live here so
 *  the spine is generic — adding a cron = one more registry entry. */
type BaseCron = {
  key: string // 'ddo-automation'
  label: string // 'DDO automation'
  drillHref: string // '/dashboard/admin/cron-health'
  /** Cron expression in UTC — must match vercel.json (heartbeat) or
   *  cron.job.schedule (pg_cron). Display + never-ran detector (Phase 2c). */
  schedule: string
  // watchdog dedup + threshold + mute keys (app_settings — both modes):
  alertStateKey: string
  lastAlertAtKey: string
  staleHoursKey: string
  failStreakKey: string
  enabledKey: string // per-cron mute (default 'true')
  /** When the watchdog first observed this cron (ISO). Stamped once; grace anchor. */
  firstSeenAtKey: string
  /** Per-cron channel override ('in_app' | 'email' | 'in_app,email'); unset ⇒ registry default. */
  channelsKey: string
  /** Per-cron audience preset key (see lib/cron-health/audiences.ts); unset ⇒ registry default. */
  audienceKey: string
  /** Per-cron snooze: ISO until-timestamp. Blank/absent/past = not snoozed.
   *  While snoozed the watchdog skips FIRES without consuming the episode. */
  snoozeUntilKey: string
  /** Stamped ONLY when a fire notification or its daily reminder was actually
   *  attempted (not muted / snoozed) — the page's "Last alert" column.
   *  last_alert_at, by contrast, bumps on clears too. */
  lastFiredAtKey: string
  /** Optional drill link the page/anomaly show for a `degraded` verdict —
   *  points at where the partial failures are visible (e.g. the email log
   *  filtered to failed sends). Static per-cron config, not payload-carried. */
  degradedDrillHref?: string
  /** Optional second drill link for a `degraded` verdict, for sends the cron gave up on
   *  (logged status 'suppressed', reason 'given_up'). Log filters AND together, so the
   *  failed-sends link above cannot show them. */
  degradedGivenUpHref?: string
  /** Optional row-level backlog shown after the Detail text (Cron health, D4). Static per-cron config, read through the service-role client in read.ts:
   *  'renewal-scans' → public.renewal_sweep_backlog(); 'dtr-flags-queue' → public.dtr_flags_queue_health() (EW #70), which can also make the row `failing`
   *  (a queue key that fails every time, or a ticket older than 2 h) through the same partial-failure path as a run result;
   *  'seven-day-no-sa' → the count the 7th-Day Duty route stores in app_settings (information only, never part of the verdict). */
  backlog?: BacklogKind
  defaultStaleHours: number
  defaultFailStreak: number
}

/** A Vercel-cron job whose route stamps a heartbeat + run outcome to app_settings. */
export type HeartbeatCron = BaseCron & {
  mode: 'heartbeat'
  // run-outcome keys (written by the monitored cron's own route):
  heartbeatKey: string
  statusKey: string
  errorKey: string
  failCountKey: string
  lastSuccessKey: string
  // run-duration keys (written by recordCronOutcome; item 7 PR2):
  durationKey: string // cron.health.<key>.last_duration_ms
  durationBaselineKey: string // cron.health.<key>.duration_baseline_ms
}

/** A pg_cron job with no Vercel route — assessed from cron.job_run_details. */
export type PgCronCron = BaseCron & {
  mode: 'pg_cron'
  jobName: string // cron.job.jobname to read from the run log
  /** The job also writes its result to public.cron_run_result_history (job_name = jobName, one row per run, #2063) and to public.cron_run_results (the latest
   *  call): Cron Health reads both for a partial failure of the newest succeeded pg_cron run (#1998); a manual call has its own history row and never replaces it. */
  runResult?: boolean
  /** Per-job wording for that partial failure (Detail text and the alert); absent = the generic guard wording (partialFailureText). */
  runResultText?: (p: PartialFailure) => string
}

/** A cron we actively monitor. */
export type MonitoredCron = HeartbeatCron | PgCronCron

/** A computed health snapshot for one monitored cron. */
export type CronHealthReport = {
  cron: MonitoredCron
  verdict: CronVerdict
  lastCronAt: string | null
  lastSuccessAt: string | null
  lastStatus: string | null
  lastError: string | null
  consecutiveFailures: number
  staleHours: number
  failStreak: number
  /** pg_cron authoritative presence (undefined/null for heartbeat crons). Lets the
   *  watchdog pick the right `missing` copy (disabled-vs-never-ran). */
  scheduled?: boolean | null
  detail: string // human-readable, e.g. "No run in 31h" / "3 consecutive failures"
  /** Last run duration (heartbeat: stamped by withCronHealth; pg_cron: from
   *  the run-details RPC). null = unknown / never measured. */
  lastDurationMs: number | null
  /** Last run took ≥10× its baseline (and ≥30s) — advisory, non-paging. */
  slow: boolean
  /** Set when the newest succeeded run reported per-guard errors in its run result (the verdict is then `failing`). */
  partialFailure?: { errors: number; firstSqlstate: string | null } | null
  /** True when the row's backlog or run-result read FAILED this pass (not "nothing there"): an `ok` verdict then proves nothing, so the watchdog holds an open episode. */
  causeUnreadable?: boolean
}
