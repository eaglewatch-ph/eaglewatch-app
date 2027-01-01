import type { BacklogKind, HeartbeatCron, MonitoredCron, PgCronCron } from './types'
import type { PartialFailure } from './run-result'
import { DEFAULT_STALE_HOURS, DEFAULT_FAIL_STREAK } from './settings'

type DefineCronInput = {
  key: string
  label: string
  /** Cron expression in UTC (must match vercel.json / cron.job.schedule). */
  schedule: string
  /** Cadence-aware default thresholds; omit for the globals (30h / 2). An admin
   *  app_settings override always wins over these (see lib/cron-health/settings.ts). */
  defaultStaleHours?: number
  defaultFailStreak?: number
  /** See BaseCron.degradedDrillHref. */
  degradedDrillHref?: string
  /** See BaseCron.degradedGivenUpHref. */
  degradedGivenUpHref?: string
  /** See BaseCron.backlog. */
  backlog?: BacklogKind
}

/** Watchdog/threshold/mute keys shared by both modes, under cron.health.<key>.*. */
function watchdogKeys(key: string) {
  const ns = `cron.health.${key}`
  return {
    alertStateKey: `${ns}.alert_state`,
    lastAlertAtKey: `${ns}.last_alert_at`,
    staleHoursKey: `${ns}.stale_hours`,
    failStreakKey: `${ns}.fail_streak`,
    enabledKey: `${ns}.enabled`,
    firstSeenAtKey: `${ns}.first_seen_at`,
    channelsKey: `${ns}.channels`,
    audienceKey: `${ns}.audience`,
    snoozeUntilKey: `${ns}.snooze_until`,
    lastFiredAtKey: `${ns}.last_fired_at`,
  }
}

/** Build a HeartbeatCron whose run-outcome keys live under cron.health.<key>.*
 *  (every entry except ddo-automation's legacy ddo.automation.* namespace).
 *  All key NAMES still live on the returned object — the spine stays generic. */
export function defineHeartbeatCron(input: DefineCronInput): HeartbeatCron {
  const ns = `cron.health.${input.key}`
  return {
    key: input.key,
    label: input.label,
    schedule: input.schedule,
    drillHref: '/dashboard/admin/cron-health',
    mode: 'heartbeat',
    heartbeatKey: `${ns}.last_cron_at`,
    statusKey: `${ns}.last_cron_status`,
    errorKey: `${ns}.last_cron_error`,
    failCountKey: `${ns}.consecutive_failures`,
    lastSuccessKey: `${ns}.last_success_at`,
    durationKey: `${ns}.last_duration_ms`,
    durationBaselineKey: `${ns}.duration_baseline_ms`,
    ...watchdogKeys(input.key),
    degradedDrillHref: input.degradedDrillHref,
    degradedGivenUpHref: input.degradedGivenUpHref,
    backlog: input.backlog,
    defaultStaleHours: input.defaultStaleHours ?? DEFAULT_STALE_HOURS,
    defaultFailStreak: input.defaultFailStreak ?? DEFAULT_FAIL_STREAK,
  }
}

/** Build a PgCronCron — no Vercel route / no heartbeat keys; assessed from
 *  cron.job_run_details via the dual-gated get_cron_job_recent_runs RPC.
 *  NOTE: `jobName` must match cron.job.jobname EXACTLY. It is checked
 *  authoritatively via get_cron_job_meta — a pg_cron rename not paired with a
 *  registry update yields present=false ⇒ a `missing` alert (fails closed). */
export function definePgCron(input: DefineCronInput & { jobName?: string; runResult?: boolean; runResultText?: (p: PartialFailure) => string }): PgCronCron {
  return {
    key: input.key,
    label: input.label,
    schedule: input.schedule,
    drillHref: '/dashboard/admin/cron-health',
    mode: 'pg_cron',
    jobName: input.jobName ?? input.key,
    ...(input.runResult ? { runResult: true } : {}),
    // the wording hook also serves a stuck backlog (its partial failure is read the same way: BaseCron.backlog)
    ...((input.runResult || input.backlog) && input.runResultText ? { runResultText: input.runResultText } : {}),
    ...watchdogKeys(input.key),
    degradedDrillHref: input.degradedDrillHref,
    degradedGivenUpHref: input.degradedGivenUpHref,
    backlog: input.backlog,
    defaultStaleHours: input.defaultStaleHours ?? DEFAULT_STALE_HOURS,
    defaultFailStreak: input.defaultFailStreak ?? DEFAULT_FAIL_STREAK,
  }
}

/** The DDO automation Vercel cron (every 6h). Run-outcome keys reuse the existing
 *  `ddo.automation.*` namespace (intentional — not migrated), so this one entry
 *  stays hand-written; watchdog/threshold/mute keys are generic. */
export const ddoAutomation: HeartbeatCron = {
  key: 'ddo-automation',
  label: 'DDO automation',
  schedule: '0 */6 * * *',
  drillHref: '/dashboard/admin/cron-health',
  mode: 'heartbeat',
  heartbeatKey: 'ddo.automation.last_cron_at',
  statusKey: 'ddo.automation.last_cron_status',
  errorKey: 'ddo.automation.last_cron_error',
  failCountKey: 'ddo.automation.consecutive_failures',
  lastSuccessKey: 'ddo.automation.last_success_at',
  durationKey: 'cron.health.ddo-automation.last_duration_ms',
  durationBaselineKey: 'cron.health.ddo-automation.duration_baseline_ms',
  alertStateKey: 'cron.health.ddo-automation.alert_state',
  lastAlertAtKey: 'cron.health.ddo-automation.last_alert_at',
  staleHoursKey: 'cron.health.ddo-automation.stale_hours',
  failStreakKey: 'cron.health.ddo-automation.fail_streak',
  enabledKey: 'cron.health.ddo-automation.enabled',
  firstSeenAtKey: 'cron.health.ddo-automation.first_seen_at',
  channelsKey: 'cron.health.ddo-automation.channels',
  audienceKey: 'cron.health.ddo-automation.audience',
  snoozeUntilKey: 'cron.health.ddo-automation.snooze_until',
  lastFiredAtKey: 'cron.health.ddo-automation.last_fired_at',
  defaultStaleHours: DEFAULT_STALE_HOURS,
  defaultFailStreak: DEFAULT_FAIL_STREAK,
}

/** McDo org-chart import staleness reminder (Vercel cron, daily 05:00 PHT).
 *  NOTE (#574): migration 20260701170000 seeded stale_hours/fail_streak
 *  app_settings ROWS for this + training-recert-snapshot +
 *  guard-requests-materialize — those persisted rows beat defaultStaleHours
 *  forever; retuning the registry default for these three does nothing until
 *  the seed rows are deleted. Do NOT seed rows for new entries. */
export const mcdoImportReminder = defineHeartbeatCron({
  key: 'mcdo-import-reminder',
  label: 'McDo import reminder',
  schedule: '0 21 * * *',
})

/** Training recert compliance snapshot (Vercel cron, daily 23:55 PHT). */
export const trainingRecertSnapshot = defineHeartbeatCron({
  key: 'training-recert-snapshot',
  label: 'Training recert snapshot',
  schedule: '55 15 * * *',
})

/** Sound-off <-> DTR day-off divergence sweep (Vercel cron, daily 07:00 PHT
 *  invocation; the sweep logic only actually runs on Mondays). */
export const soundoffDtrDivergence = defineHeartbeatCron({
  key: 'soundoff-dtr-divergence',
  label: 'DTR divergence sweep',
  schedule: '0 23 * * *',
})

/** SA open-duty nudge (hourly): personal reminder when a duty Start has no End. */
export const saOpenDutyNudge = defineHeartbeatCron({
  key: 'sa-open-duty-nudge',
  label: 'SA open-duty nudge',
  schedule: '0 * * * *',
  defaultStaleHours: 4,
  defaultFailStreak: 3,
})

/** Signed-DMC overdue notices (daily, `30 0 * * *` UTC = 08:30 PHT): SA reminder per overdue store-period + a count notice to Manhour admins. */
export const dmcSignedOverdue = defineHeartbeatCron({
  key: 'dmc-signed-overdue',
  label: 'Signed DMC overdue reminders',
  schedule: '30 0 * * *',
  defaultStaleHours: 30,
  defaultFailStreak: 2,
})

/** SA payroll period-close digest (daily): admin summary the day after an SA period ends. */
export const saPayrollPeriodDigest = defineHeartbeatCron({
  key: 'sa-payroll-period-digest',
  label: 'SA payroll period digest',
  schedule: '30 21 * * *',
  defaultStaleHours: 30,
  defaultFailStreak: 2,
})

/** SA payroll unsubmitted-DMC digest (Vercel cron, weekly Mon 11:30 PHT =
 *  `30 3 * * 1` UTC — the 09:00/09:30/10:00/10:30/11:00 Monday slots are taken by
 *  accessibility-nudge, data-completeness-digest, cron-health-digest,
 *  ao-training-gap-digest and idof-paper-trail-nudge respectively). Reminds each
 *  SA of the periods they still owe a Weekly Accomplishment DMC for. 192h stale
 *  window (weekly cadence, 8 days of slack). */
export const saPayrollUnsubmittedDigest = defineHeartbeatCron({
  key: 'sa-payroll-unsubmitted-digest',
  label: 'SA payroll unsubmitted digest',
  schedule: '30 3 * * 1',
  defaultStaleHours: 192,
})

/** Guard request materialization (Vercel cron, daily 00:00 PHT). Converted
 *  from pg_cron when the notification fan-out moved to Node so the three
 *  request_* cron kinds could route via the registry — state changes still
 *  live in the cron_materialize_due_requests() SQL RPC the route calls.
 *  NOTE: migration 20260701170000 seeded stale_hours/fail_streak rows for
 *  this key (see the mcdo-import-reminder note above) — those persisted
 *  values survive the mode conversion and still beat the defaults here. */
export const guardRequestsMaterialize = defineHeartbeatCron({
  key: 'guard-requests-materialize',
  label: 'Guard request materialization',
  schedule: '0 16 * * *',
})

// ---- Phase 2a Tier-A additions (see the spec's per-cron threshold table) ----

/** Email pump for cron-inserted notifications (every 15 min). If this stalls,
 *  its own alert's EMAIL can't send, but the in-app inbox alert fires directly
 *  via notifyAdmins (not through this pump) — the stall is still surfaced. */
export const processNotificationEmails = defineHeartbeatCron({
  key: 'process-notification-emails',
  label: 'Notification email pump',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
  // Degraded = some sends failed (retried next run). Pump emails log with
  // source='personal'; kind varies per row, so source+status is the filter.
  degradedDrillHref: '/dashboard/admin/notifications/email-log?source=personal&status=failed',
  degradedGivenUpHref: '/dashboard/admin/notifications/email-log?source=personal&status=suppressed&reason=given_up',
})

/** Retry queue for per-recipient notifier emails whose own send failed while another recipient of the same blast was accepted (every 15 min;
 *  rows in email_retry_queue, lib/notifications/email-retry.ts, #2288). Degraded = some retries failed again (they back off 15 min / 1 h / 4 h,
 *  then are abandoned after 4 attempts or 24 h). */
export const emailRetry = defineHeartbeatCron({
  key: 'email-retry',
  label: 'Email retry queue',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
  degradedDrillHref: '/dashboard/admin/notifications/email-log?status=failed',
})

/** Discipline-case notice outbox (every 15 min; lib/movements/discipline-notice.ts, #3416). A filed discipline-case Request Back To Duty owes the admins one notice;
 *  the submit kicks it, this sweep delivers what a lost reply or a stopped server left owed (rows older than 2 min), and gives up a notice owed for more than 24 h.
 *  Degraded = a delivery failed this run (retried next run) or a notice was given up. */
export const disciplineNoticeSweep = defineHeartbeatCron({
  key: 'discipline-notice-sweep',
  label: 'Discipline-case notice sweep',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
})

/** Arrival Sound-off overdue + reminder sweep (every 15 min). */
export const arrivalSoundoffSweep = defineHeartbeatCron({
  key: 'arrival-soundoff-sweep',
  label: 'Arrival sound-off sweep',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
})

/** AWOL candidate detection sweep (daily 00:30 PHT). */
export const awolDetectionSweep = defineHeartbeatCron({
  key: 'awol-detection-sweep',
  label: 'AWOL detection sweep',
  schedule: '30 16 * * *',
})

/** AWOL (Unverified) auto-status sweep (daily 06:00 PHT). */
export const awolUnverifiedSweep = defineHeartbeatCron({
  key: 'awol-unverified-sweep',
  label: 'AWOL unverified sweep',
  schedule: '0 22 * * *',
})

/** DAR deadline checker (pg_cron, every 15 min). Jobname has underscores. */
export const cronDarCheckDeadlines = definePgCron({
  key: 'cron_dar_check_deadlines',
  label: 'DAR deadline checker',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
})

// ---- Phase 2b bulk coverage — 15 Vercel Tier B/C + 7 pg_cron ----
// Thresholds from the spec's per-cron table (cadence-aware; weekly jobs get
// wide windows). Schedules must match vercel.json / cron.job.schedule exactly.

/** Manhour period totals recompute (Vercel cron, daily 02:00 PHT). */
export const manhourPeriodSnapshot = defineHeartbeatCron({
  key: 'manhour-period-snapshot',
  label: 'Manhour period snapshot',
  schedule: '0 18 * * *',
})

/** Nightly shift-mix trend snapshot for BOTH store-shift clients
 *  (McDonald's + Planet Sports). One Vercel cron, one heartbeat. */
export const mcdoShiftSnapshot = defineHeartbeatCron({
  key: 'mcdo-shift-snapshot',
  label: 'Store shift snapshot (McDo + PS)',
  schedule: '50 15 * * *',
})

/** Detachment coverage-health + IDOF KPI refresh (Vercel cron, hourly). */
export const coverageHealthRefresh = defineHeartbeatCron({
  key: 'coverage-health-refresh',
  label: 'Coverage health refresh',
  schedule: '0 * * * *',
  defaultStaleHours: 4,
  defaultFailStreak: 3,
})

/** Orphan storage-object cleanup (Vercel cron, daily 01:00 PHT). */
export const cleanupOrphanStorage = defineHeartbeatCron({
  key: 'cleanup-orphan-storage',
  label: 'Orphan storage cleanup',
  schedule: '0 17 * * *',
})

/** Sound-off selfie retention, 3 years (Vercel cron, daily 01:30 PHT; a no-op until the owner switches its registry row on). */
export const selfieRetention = defineHeartbeatCron({
  key: 'selfie-retention',
  label: 'Selfie retention (3 years)',
  schedule: '30 17 * * *',
})

/** One stored form for photo and video links (Vercel cron, every 10 min 03:00-03:50 PHT; only reports until the owner switches one of its registry rows on). */
export const convertMediaLinks = defineHeartbeatCron({
  key: 'convert-media-links',
  label: 'Photo and video link conversion',
  schedule: '*/10 19 * * *',
})

/** Renewal orphan-scan sweep (Vercel cron, daily 01:10 PHT). */
export const renewalScanSweep = defineHeartbeatCron({
  key: 'renewal-scan-sweep',
  label: 'Renewal scan sweep',
  schedule: '10 17 * * *',
  backlog: 'renewal-scans',
})

/** Expired/revoked share-token purge (Vercel cron, daily 01:20 PHT). Deletes
 *  UIR/CI/Inspection share tokens that became unusable > 30 days ago. */
export const shareTokenPurge = defineHeartbeatCron({
  key: 'share-token-purge',
  label: 'Share token purge',
  schedule: '20 17 * * *',
})

/** email_delivery_events retention (Vercel cron, daily 01:40 PHT). Tiered:
 *  sent/delivery_delayed 90d, delivered 12mo (must outlive every bounce it can
 *  clear — see WARN_WINDOW_MS in lib/notifications/delivery-status.ts),
 *  bounced/complained/failed kept indefinitely. */
export const emailDeliveryPurge = defineHeartbeatCron({
  key: 'email-delivery-purge',
  label: 'Email delivery events purge',
  schedule: '40 17 * * *',
})

/** Document-expiry reminder fan-out (Vercel cron, daily 08:00 PHT). */
export const expiringDocumentsSweep = defineHeartbeatCron({
  key: 'expiring-documents-sweep',
  label: 'Expiring documents sweep',
  schedule: '0 0 * * *',
})

/** 201 hard-copy promise reminders (outbox enqueue/claim/deliver) plus the scan-history purge sweep (Vercel cron, daily 08:00 PHT). */
export const doc201PromiseSweep = defineHeartbeatCron({
  key: 'doc201-promise-sweep',
  label: '201 hard-copy due-date sweep',
  schedule: '0 0 * * *',
})

/** Training no-activity ("stuck") sweep (Vercel cron, daily 09:00 PHT). */
export const trainingStuckSweep = defineHeartbeatCron({
  key: 'training-stuck-sweep',
  label: 'Training stuck sweep',
  schedule: '0 1 * * *',
})

/** Training refresher due/overdue sweep (Vercel cron, daily 10:00 PHT). */
export const trainingRecertSweep = defineHeartbeatCron({
  key: 'training-recert-sweep',
  label: 'Training recert sweep',
  schedule: '0 2 * * *',
})

/** Training retro-mode flip + grace warnings (Vercel cron, daily 11:00 PHT). */
export const trainingRetroSweep = defineHeartbeatCron({
  key: 'training-retro-sweep',
  label: 'Training retro sweep',
  schedule: '0 3 * * *',
})

/** Instant website-lead email dispatcher (Vercel cron, every 5 min). */
export const websiteLeadsDispatch = defineHeartbeatCron({
  key: 'website-leads-dispatch',
  label: 'Website leads dispatch',
  schedule: '*/5 * * * *',
  defaultStaleHours: 2,
  defaultFailStreak: 3,
})

/** Website-leads digest (Vercel cron, Mon+Thu 08:00 PHT — 108h > 4-day gap). */
export const websiteLeadsDigest = defineHeartbeatCron({
  key: 'website-leads-digest',
  label: 'Website leads digest',
  schedule: '0 0 * * 1,4',
  defaultStaleHours: 108,
})

/** Stale-geocode retry batch (Vercel cron, daily 03:30 PHT). */
export const staleGeocodeRetry = defineHeartbeatCron({
  key: 'stale-geocode-retry',
  label: 'Stale geocode retry',
  schedule: '30 19 * * *',
})

/** Manhour IDOF-drift digest (Vercel cron, weekly Mon 08:30 PHT — 192h = 8d). */
export const manhourDriftDigest = defineHeartbeatCron({
  key: 'manhour-drift-digest',
  label: 'Manhour drift digest',
  schedule: '30 0 * * 1',
  defaultStaleHours: 192,
})

/** Supervisors' morning summary (Vercel cron, daily 06:30 PHT, retried 08:30 PHT). */
export const supervisorDailySummary = defineHeartbeatCron({
  key: 'supervisor-daily-summary',
  label: 'Supervisor daily summary',
  schedule: '30 0,22 * * *',
})

/** DAR not-filed morning digest (Vercel cron, daily 10:30 PHT). Reports yesterday's missed DARs. */
export const darNotFiledDigest = defineHeartbeatCron({
  key: 'dar-not-filed-digest',
  label: 'DAR not-filed digest',
  schedule: '30 2 * * *',
})

/** DMC snapshot-drift sweep (Vercel cron, daily 04:20 PHT). Re-checks signed
 *  charts against live DTR and writes dmc_documents.drift_*.
 *  NOTE: unrelated to `manhour-drift-digest`, which is duty-window↔IDOF drift. */
export const dmcDriftSweep = defineHeartbeatCron({
  key: 'dmc-drift-sweep',
  label: 'DMC snapshot drift sweep',
  schedule: '20 20 * * *',
})

/** Auto-close of stores whose authorized manhours have all ended (Vercel cron, daily 02:30 PHT). */
export const detachmentAutoClose = defineHeartbeatCron({
  key: 'detachment-auto-close',
  label: 'Auto-close ended stores',
  schedule: '30 18 * * *',
})

/** Auto-close of payroll periods past their end date plus grace days (Vercel cron, daily 01:50 PHT). */
export const payrollPeriodAutoClose = defineHeartbeatCron({
  key: 'payroll-period-auto-close',
  label: 'Auto-close payroll periods',
  schedule: '50 17 * * *',
})

/** Detachment data-completeness digest (Vercel cron, weekly Mon 09:30 PHT). */
export const dataCompletenessDigest = defineHeartbeatCron({
  key: 'data-completeness-digest',
  label: 'Data completeness digest',
  schedule: '30 1 * * 1',
  defaultStaleHours: 192,
})

/** Critical-incident morning board — open past target, awaiting email, CCTV
 *  outstanding — 07:00 PHT daily (23:00 UTC). Skips when nothing is outstanding. */
export const ciOpsDigest = defineHeartbeatCron({
  key: 'ci-ops-digest',
  label: 'Critical incidents — morning board',
  schedule: '0 23 * * *',
  defaultStaleHours: 30,
})

/** Deployment statistics weekly digest — Monday 08:00 PHT (00:00 UTC) with a 12:00 PHT (04:00 UTC) retry run: last Mon-Sun against the
 *  week before, emailed to super admins once per week x recipient. Stale after 8 days (192h), like the other weekly digests. */
export const deploymentStatsWeeklyDigest = defineHeartbeatCron({
  key: 'deployment-stats-weekly-digest',
  label: 'Deployment statistics: weekly digest',
  schedule: '0 0,4 * * 1',
  defaultStaleHours: 192,
})

/** Medical 201 digest — APE/Chest PA world-state + month-end supervisor
 *  clinic nudge (Vercel cron, weekly Mon 06:00 PHT — 192h = 8d). */
export const medicalDocsDigest = defineHeartbeatCron({
  key: 'medical-docs-digest',
  label: 'Medical 201 digest',
  schedule: '0 22 * * 0',
  defaultStaleHours: 192,
})

/** On-duty missing-guard-code digest (Vercel cron, daily 07:30 PHT — 48h stale).
 *  Fires only when a NEW on-/borrowed-duty guard appears with a blank guard_code. */
export const onDutyGuardCodeDigest = defineHeartbeatCron({
  key: 'onduty-guard-code-digest',
  label: 'On-duty guard-code digest',
  schedule: '30 23 * * *',
  defaultStaleHours: 48,
})

/** Slot-link re-match digest (Vercel cron, daily 08:15 PHT — 48h stale).
 *  Re-runs the unlinked-manpower matcher; fires only when a row that had no
 *  confident match becomes a strong one-click (new employee registered, phone
 *  recorded). */
export const slotLinkRematchDigest = defineHeartbeatCron({
  key: 'slot-link-rematch-digest',
  label: 'Slot-link re-match digest',
  schedule: '15 0 * * *',
  defaultStaleHours: 48,
})

/** Site-survey reminder fan-out (Vercel cron, daily 09:00 PHT). */
export const websiteSurveyReminders = defineHeartbeatCron({
  key: 'website-survey-reminders',
  label: 'Website survey reminders',
  schedule: '0 1 * * *',
})

/** Discipline stalled-case auto-nudge (Vercel cron, daily 05:00 PHT). The
 *  wrapper heartbeat replaces the route's old bespoke
 *  discipline.autonudge.last_cron_at stamp (orphan row deleted in the smoke). */
export const disciplineStalledNudge = defineHeartbeatCron({
  key: 'discipline-stalled-nudge',
  label: 'Discipline stalled nudge',
  schedule: '0 21 * * *',
})

/** Borrowed-guard auto-return (pg_cron, daily 00:05 PHT). */
export const borrowedAutoReturn = definePgCron({
  key: 'borrowed-auto-return',
  label: 'Borrowed auto-return',
  schedule: '5 16 * * *',
  runResult: true, // also writes public.cron_run_result_history (a row per run, #2063) and public.cron_run_results (the latest call): a run that caught per-guard errors still shows as failing, even after a manual call
})

/** Consecutive-duty streak matview refresh (pg_cron, every 5 min). */
export const refreshConsecutiveStreaks = definePgCron({
  key: 'refresh-consecutive-streaks',
  label: 'Consecutive streaks refresh',
  schedule: '*/5 * * * *',
  defaultStaleHours: 2,
  defaultFailStreak: 3,
})

/** Cron Health wording for the 7th-Day Duty reconcile's run result: SD001 = the mass-void brake held a run that would have voided more than 25 days. */
export function sevenDayReconcileText(p: PartialFailure): string {
  return p.firstSqlstate === 'SD001'
    ? 'A run that would void more than 25 duty days was held back (nothing was voided); check the DTR data, then an admin runs the full reconcile with the mass-void go'
    : `${p.errors} reconcile error${p.errors === 1 ? '' : 's'}`
}

/** 7th-Day Duty reconcile, chained on the streak refresh (pg_cron, minutes 1,6,11 ... one minute after each refresh). A raise inside it is a failed run (the refresh is untouched);
 *  the mass-void brake writes a run result (SD001) instead. */
export const sevenDayReconcile = definePgCron({
  key: 'seven-day-reconcile',
  label: '7th-Day Duty reconcile',
  schedule: '1-59/5 * * * *',
  defaultStaleHours: 2,
  defaultFailStreak: 3,
  runResult: true,
  runResultText: sevenDayReconcileText,
})

/** 7th-Day Duty nightly full reconcile (pg_cron, daily 02:30 PHT): refreshes the streak matview, then reconciles every day since the floor. */
export const sevenDayReconcileFull = definePgCron({
  key: 'seven-day-reconcile-full',
  label: '7th-Day Duty full reconcile',
  schedule: '30 18 * * *',
  runResult: true,
  runResultText: sevenDayReconcileText,
})

/** 7th-Day Duty hourly steps (pg_cron, hourly at :10): advance request expiry and the overdue events. */
export const sevenDayHourly = definePgCron({
  key: 'seven-day-hourly',
  label: '7th-Day Duty hourly',
  schedule: '10 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
})

/** app_settings key of the latest count of guards on day 6 at a site with no SA login: written by the seven-day-deliver route, read for its Cron health row (backlog.ts). */
export const SEVEN_DAY_NO_SA_KEY = 'cron.health.seven-day-deliver.upcoming_no_sa'

/** 7th-Day Duty notice delivery (Vercel cron, every 15 min): reads seven_day_events after the delivery cursor, writes the in-app notices and the day-6 notices to the
 *  site SAs, then sends the email copy of the kinds an admin turned email on for. Degraded = a group failed or was given up after 5 attempts, the day-6 notices
 *  errored, or some emails failed (retried next run). The row's Detail also counts the day-6 guards at sites with no SA login (not an alert). */
export const sevenDayDeliver = defineHeartbeatCron({
  key: 'seven-day-deliver',
  label: '7th-Day Duty notices',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
  degradedDrillHref: '/dashboard/admin/notifications/email-log?source=personal&status=failed',
  degradedGivenUpHref: '/dashboard/admin/notifications/email-log?source=personal&status=suppressed&reason=given_up',
  backlog: 'seven-day-no-sa',
})

/** Nightly DAR roster snapshot (pg_cron, daily 00:30 PHT). */
export const computeDarRosterSnapshotNightly = definePgCron({
  key: 'compute_dar_roster_snapshot_nightly',
  label: 'DAR roster snapshot',
  schedule: '30 16 * * *',
})

/** Guard-demand daily snapshot (pg_cron, daily 23:55 PHT). */
export const demandDailySnapshot = definePgCron({
  key: 'demand-daily-snapshot',
  label: 'Demand daily snapshot',
  schedule: '55 15 * * *',
})

/** KPI daily snapshot (pg_cron, daily 23:55 PHT). */
export const snapshotKpisDaily = definePgCron({
  key: 'snapshot_kpis_daily',
  label: 'KPI daily snapshot',
  schedule: '55 15 * * *',
})

/** Cron Health wording for the 201 freeze's run result: each error is a month whose list was not saved; the counts are always saved first. */
export function doc201MonthListText(p: PartialFailure): string {
  return `Month list not saved for ${p.errors} month${p.errors === 1 ? '' : 's'} (counts are safe)`
}

/** Expired-201 history month freezer (pg_cron, daily 00:20 PHT). Freezes a
 *  closed month's expired-document counts once; a silent stop leaves the
 *  monthly history table on live (drifting) figures. */
export const doc201FreezeExpiredHistory = definePgCron({
  key: 'doc201-freeze-expired-history',
  label: 'Expired 201 history freeze',
  schedule: '20 16 * * *',
  // The freeze writes a run result with errors = 1 and first_sqlstate DL001 when the saved list of a month did not match the saved totals (#2048).
  runResult: true,
  runResultText: doc201MonthListText,
})

/** Rate-limit bucket cleanup (pg_cron, every 15 min). */
export const rateLimitBucketsCleanup = definePgCron({
  key: 'rate_limit_buckets_cleanup',
  label: 'Rate-limit buckets cleanup',
  schedule: '*/15 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 3,
})

/** Guard-request access-log retention (pg_cron, weekly Sun 02:00 PHT). */
export const guardRequestAccessLogRetention = definePgCron({
  key: 'guard-request-access-log-retention',
  label: 'Access-log retention',
  schedule: '0 18 * * 6',
  defaultStaleHours: 192,
})

/** pg_cron run-history retention — prunes cron.job_run_details >30d (weekly Mon 04:00 PHT).
 *  Added in 2c so job_run_details doesn't grow unbounded; self-monitored here. */
export const cronRunDetailsRetention = definePgCron({
  key: 'cron-run-details-retention',
  label: 'Cron run-history retention',
  schedule: '0 20 * * 0',
  defaultStaleHours: 192,
})

/** Cron Health wording for the DTR flag queue: a site-day that fails its recompute every time (errors >= 3 in a row) or, with no failing key, a queue whose oldest ticket is over 2 h old. */
export function dtrFlagsQueueText(p: PartialFailure): string {
  if (p.errors <= 0) return 'the oldest queued flag recompute is more than 2 hours old; flags stay stale until the queue drains'
  return `${p.errors} site-day${p.errors === 1 ? ' keeps' : 's keep'} failing the flag recompute${p.firstSqlstate ? ` (first error code ${p.firstSqlstate})` : ''}; ${p.errors === 1 ? 'its' : 'their'} flags stay stale`
}

/** DTR flag queue drain (pg_cron, every minute; #3099/#3114/#2963). Recomputes
 *  the flags of any guard-day whose recompute could not take its lock within
 *  200 ms and was queued instead; if it silently stops, those days keep stale
 *  flags (missing or wrong "conflict" / "no time-out" markers) until the next
 *  save on that day. The job returns normally even when one site-day's recompute
 *  errors every time (pg_cron records SUCCEEDED), so the row also reads the queue
 *  (EW #70): failing when a site-day errored 3 times in a row or the oldest ticket
 *  is over 2 h old; it clears by itself once the key succeeds. */
export const dtrFlagsDrain = definePgCron({
  key: 'dtr-flags-drain',
  label: 'DTR flag queue drain',
  schedule: '* * * * *',
  defaultStaleHours: 1,
  defaultFailStreak: 5,
  backlog: 'dtr-flags-queue',
  runResultText: dtrFlagsQueueText,
})

/** Website-leads trash retention — purges trashed leads past the retention
 *  window (weekly Mon 03:00 PHT). Retention days are overridable via the
 *  `website_leads.trash_retention_days` app_setting (default 90, clamped 7-730).
 *  Worth monitoring: if it silently stops, deleted leads' PII is kept forever. */
export const websiteLeadsTrashRetention = definePgCron({
  key: 'website-leads-trash-retention',
  label: 'Website-leads trash retention',
  schedule: '0 19 * * 0',
  defaultStaleHours: 192,
})

/** Applicants line day close (pg_cron, daily 15:55 UTC = 23:55 PHT): writes the day's counts by status and closes the visits still
 *  open. A missed night is made up by the next run; if it stops altogether, no counts are written and old phone sessions are kept. */
export const applicantsDayClose = definePgCron({
  key: 'applicants-day-close',
  label: 'Applicants day close',
  schedule: '55 15 * * *',
})

/** Weekly always-fire cron-health green-light digest (Vercel cron, Mon 10:00
 *  PHT — after the drift 08:30 and completeness 09:30 digests). 192h stale
 *  window (weekly cadence). Monitors itself via MONITORED_CRONS like any
 *  other heartbeat cron. */
export const cronHealthDigest = defineHeartbeatCron({
  key: 'cron-health-digest',
  label: 'Cron health digest',
  schedule: '0 2 * * 1',
  defaultStaleHours: 192,
})

/** Weekly digest of Assignment Orders filed over a training gap (Vercel
 *  cron, Mon 10:30 PHT — the 09:00/09:30/10:00 Monday slots are already
 *  taken by accessibility-nudge/awol-batch-reminder, data-completeness-digest,
 *  and cron-health-digest respectively; this sits in the next free gap,
 *  before idof-paper-trail-nudge at 11:00). 192h stale window (weekly
 *  cadence). Source: guard_movement_reports.training_warning — see
 *  lib/movements/ao-training-gap-digest.ts. */
export const aoTrainingGapDigest = defineHeartbeatCron({
  key: 'ao-training-gap-digest',
  label: 'AO training-gap digest',
  schedule: '30 2 * * 1',
  defaultStaleHours: 192,
})

/** AWOL weekly-batch behind-schedule reminder (weekdays 09:00 PHT; nudges from
 *  the configured start day through Friday while the batch is unapproved).
 *  Weekend gap Fri 01:00 UTC → Mon 01:00 UTC is 72h — 80h adds slack. */
export const awolBatchReminder = defineHeartbeatCron({
  key: 'awol-batch-reminder',
  label: 'AWOL batch reminder',
  schedule: '0 1 * * 1-5',
  defaultStaleHours: 80,
})

/** IDOF paper-trail nudge (Vercel cron, weekly Mon 11:00 PHT — 192h = 8d). */
export const idofPaperTrailNudge = defineHeartbeatCron({
  key: 'idof-paper-trail-nudge',
  label: 'IDOF paper-trail nudge',
  schedule: '0 3 * * 1',
  defaultStaleHours: 192,
})

/** IDOF lines waiting on Accounting 7+ days (Vercel cron, weekly Mon 11:10 PHT — 192h = 8d;
 *  ten minutes after idof-paper-trail-nudge). Hub ledger rule applyWaitingOnAccounting. */
export const idofAccountingWaiting = defineHeartbeatCron({
  key: 'idof-accounting-waiting',
  label: 'IDOF waiting on Accounting',
  schedule: '10 3 * * 1',
  defaultStaleHours: 192,
})

/** Post Inspections automation (Vercel cron, hourly): missed-round sweep +
 *  end-of-shift digest. defaultStaleHours 3 (hourly cadence, tolerate 2 misses). */
export const postInspectionsAutomation = defineHeartbeatCron({
  key: 'post-inspections-automation',
  label: 'Post inspections automation',
  schedule: '0 * * * *',
  defaultStaleHours: 3,
  defaultFailStreak: 2,
})

/** Accessibility overdue nudge (Vercel cron, weekly Mondays 09:00 PHT — 01:00
 *  UTC). 192h stale window (weekly cadence). */
export const accessibilityNudge = defineHeartbeatCron({
  key: 'accessibility-nudge',
  label: 'Accessibility overdue nudge',
  schedule: '0 1 * * 1',
  defaultStaleHours: 192,
})

/** Augmentation report auto-complete sweep (Vercel cron, daily 22:00 UTC =
 *  06:00 PHT, after the DTR day is fully written). Closes out approved
 *  "awaiting closeout" augmentation reports whose actual DTR exactly matches
 *  the plan (PR5c Task 5c-1) — humans only need to review mismatches. */
export const augmentationAutocomplete = defineHeartbeatCron({
  key: 'augmentation-autocomplete',
  label: 'Augmentation auto-complete sweep',
  schedule: '0 22 * * *',
})

/** Daily watchdog that recomputes the experience-drain anomaly and escalates a
 *  `danger`-severity read to the admin inbox + email (experience.drain_alert). */
export const experienceDrainWatch = defineHeartbeatCron({
  key: 'experience-drain-watch',
  label: 'Experience drain watchdog',
  schedule: '45 1 * * *',
})

/** Monthly auto-recalibration of the experience-drain thresholds from organic
 *  episode flow (lib/experience/recalibrate.ts). Refuses (successful no-op)
 *  until ≥6 complete organic months exist (~Nov 2026). */
export const experienceDrainRecalibrate = defineHeartbeatCron({
  key: 'experience-drain-recalibrate',
  label: 'Experience drain auto-recalibration',
  schedule: '15 2 1 * *',
  // monthly: the longest gap is 31 days, plus the usual 30 h grace
  defaultStaleHours: 774,
})

/** Monthly nudge (1st of the month) that checks whether LAST month's 1/5/10-yr
 *  loyalty-award milestone anniversaries were actually actioned
 *  (lib/experience/milestone-nudge.ts). Silent when un-actioned count is 0 —
 *  only escalates a non-zero backlog to the admin inbox + email
 *  (experience.milestone_nudge), alongside a heads-up count of this month's
 *  upcoming anniversaries. */
export const experienceMilestoneNudge = defineHeartbeatCron({
  key: 'experience-milestone-nudge',
  label: 'Loyalty-award milestone nudge',
  schedule: '30 2 1 * *',
  // monthly: the longest gap is 31 days, plus the usual 30 h grace
  defaultStaleHours: 774,
})

/** 201 list import-staleness reminder (Vercel cron, daily 05:15 PHT). Nudges
 *  deployment admins when the newest COMMITTED 201-list import is older than
 *  DOC201_IMPORT_STALE_DAYS (21); re-nudges at most every 7 days while stale.
 *  Registry row (kind doc201_import.stale) + app_settings cursor row seeded
 *  by migration 20260724120000 (Task 1).
 *
 *  Also carries two riders: the renewal-queue aging tripwire, and per-COLUMN
 *  staleness (kind doc201_import.column_stale) — a 201 export that drops an
 *  optional column leaves that document type frozen while the import itself
 *  looks punctual. Only the column check reports `degraded`, which is why the
 *  drill link points at the Overview's Freshness panel (Import health, which opens for #freshness) rather than at this
 *  cron's own page. */
export const doc201ImportReminder = defineHeartbeatCron({
  key: 'doc201-import-reminder',
  label: '201 list import reminder',
  schedule: '15 21 * * *',
  degradedDrillHref: '/dashboard/admin/deployment/expiring-files?tab=overview#freshness',
})

/** Hourly heads-up (Vercel cron, :25 past every hour) for a 201-list import left
 *  unfinished (stopped halfway, or superseded by a newer import) for more than an
 *  hour. One aggregated admin notification per run, at most one nudge per batch per
 *  PHT day (cursor app_settings doc201.unfinished_import.notified); kill switch is
 *  the notification_registry row doc201_import.unfinished. `degraded` tracks the
 *  overdue state itself, independent of dedupe, and drills to the Import page where
 *  the batch is finished or discarded. See lib/doc201/unfinished-reminder.ts. */
export const doc201UnfinishedImport = defineHeartbeatCron({
  key: 'doc201-unfinished-import',
  label: '201 import left unfinished',
  schedule: '25 * * * *',
  degradedDrillHref: '/dashboard/admin/deployment/expiring-files/import',
})

/** Hourly (:20): a supervisor-filed Beyond 12 / Unmanned Post report still Initial 24 hours after filing gets one reminder (the two departments and the
 *  filer). Claims each report once and releases a report whose notice did not write, so a failed delivery is retried next hour. */
export const beyond12InitialOverdue = defineHeartbeatCron({
  key: 'beyond-12-initial-overdue',
  label: 'Beyond 12 Initial reminder',
  schedule: '20 * * * *',
  degradedDrillHref: '/dashboard/reports/beyond-12-hours',
})

/** Every cron the watchdog monitors. Add an entry (heartbeat: also wrap that
 *  cron's route with withCronHealth; pg_cron: nothing else needed) to monitor
 *  another. New entries auto-appear in the hourly watchdog + panel + anomaly. */
/** Deployment Statistics nightly rollup (Vercel cron since Statistics PR4;
 *  was pg_cron — converted so it can report `degraded` when an upstream
 *  snapshot source is empty for the rolled-up day, which a pg_cron entry
 *  structurally cannot). Daily 00:45 PHT = 16:45 UTC — after the demand
 *  snapshot (23:55 PHT), the unmanned materialization (00:15 PHT) and the DAR
 *  roster snapshot (00:30 PHT), so the day it rolls up is already complete.
 *  The compute is the unchanged compute_deployment_stats(p_date) RPC; the
 *  route adds the source checks. See lib/deployment-stats/rollup.ts. */
export const deploymentStatsDaily = defineHeartbeatCron({
  key: 'deployment-stats-daily',
  label: 'Deployment statistics rollup',
  schedule: '45 16 * * *',
  degradedDrillHref: '/dashboard/admin/deployment/statistics',
})

/** Nightly unmanned-post materialization (Vercel cron, 00:15 PHT = 16:15 UTC).
 *  Files `unmanned_post_reviews` for the trailing 14 days across the McDo + PS
 *  scope. Before this existed the rows were LAZY — written only when someone
 *  loaded Manpower Deviation — and the table silently stopped at 2026-07-28.
 *  Scheduled ahead of deployment-stats-daily (16:45 UTC), which reads these
 *  rows for its `unmanned_post` metric, and ahead of awol-detection-sweep
 *  (16:30 UTC). See lib/unmanned/sweep.ts. */
export const unmannedMaterialize = defineHeartbeatCron({
  key: 'unmanned-materialize',
  label: 'Unmanned post materialization',
  schedule: '15 16 * * *',
  degradedDrillHref: '/dashboard/admin/manhour/manpower-deviation?type=unmanned',
})

/** Travel Grades daily: route-cache fill + snapshot (Vercel cron, 04:45 PHT). */
export const travelGradesDaily = defineHeartbeatCron({
  key: 'travel-grades-daily',
  label: 'Travel grades daily',
  schedule: '45 20 * * *',
  defaultStaleHours: 48,
})

/** Travel Grades weekly flagged digest (Vercel cron, Mon 09:15 PHT — 192h = 8d). */
export const travelFlaggedDigest = defineHeartbeatCron({
  key: 'travel-flagged-digest',
  label: 'Travel flagged digest',
  schedule: '15 1 * * 1',
  defaultStaleHours: 192,
})

/** Daily Guard Fatigue admin alert (Vercel cron, 07:45 PHT = 23:45 UTC).
 *  Reads v_dtr_duty_streak_current for guards at 14+ consecutive duty days and
 *  alerts once per streak episode, re-alerting every 7 further days. Runs in
 *  the PHT morning so the previous day's DTR (derived from sound-offs) has
 *  settled. See lib/fatigue/fatigue-sweep.ts. */
export const guardFatigueAlert = defineHeartbeatCron({
  key: 'guard-fatigue-alert',
  label: 'Guard fatigue alert',
  schedule: '45 23 * * *',
  degradedDrillHref: '/dashboard/admin/anomalies/guard-fatigue',
})

/** Weekly Guard Fatigue supervisor digest (Vercel cron, Mon 08:45 PHT =
 *  00:45 UTC Mon). One digest per detachment: guards past 14 consecutive duty
 *  days plus the 7-13 day watch list. Weekly cadence, so a missed run is a full
 *  week of silence — the stale threshold is widened accordingly. */
export const guardFatigueDigest = defineHeartbeatCron({
  key: 'guard-fatigue-digest',
  label: 'Guard fatigue digest (supervisors)',
  schedule: '45 0 * * 1',
  defaultStaleHours: 192,
  degradedDrillHref: '/dashboard/admin/anomalies/guard-fatigue',
})

/** Weekly 201 standing-backlog digest (Vercel cron, Mon 08:15 PHT = 00:15 UTC
 *  Mon). One digest per detachment listing the documents that are ALREADY
 *  expired there — the daily expiring-documents-sweep only ever announces new
 *  crossings, so the standing backlog was silent. Weekly cadence, so a missed
 *  run costs a full week: widened stale threshold, same as the fatigue digest.
 *  See lib/doc201/backlog-digest-sweep.ts. */
export const doc201BacklogDigest = defineHeartbeatCron({
  key: 'doc201-backlog-digest',
  label: '201 expired-backlog digest (supervisors)',
  schedule: '15 0 * * 1',
  defaultStaleHours: 192,
  degradedDrillHref: '/dashboard/admin/deployment/expiring-files?tab=overview#by-detachment',
})

/**
 * Hourly read of pg_stat_database's cumulative commit/rollback counters,
 * compared against the previous reading. 98.5% of every transaction on this
 * database was a rollback for six days in 2026-09 and nothing said so; this is
 * the one cheap number that would have.
 */
export const dbRollbackRatio = defineHeartbeatCron({
  key: 'db-rollback-ratio',
  label: 'Database rollback ratio',
  schedule: '35 * * * *',
})

/** AI grammar overnight pre-generation — submit (spec §17.4.3), daily 01:05 PHT. */
export const aiGrammarBatchSubmit = defineHeartbeatCron({
  key: 'ai-grammar-batch-submit',
  label: 'AI grammar batch submit',
  schedule: '5 17 * * *',
  defaultStaleHours: 30,
})

/** AI grammar overnight pre-generation — collect, every 30 minutes. */
export const aiGrammarBatchCollect = defineHeartbeatCron({
  key: 'ai-grammar-batch-collect',
  label: 'AI grammar batch collect',
  schedule: '*/30 * * * *',
  defaultStaleHours: 2,
})

/** UIR → McDo form auto-send: the sender, every minute (lease, recovery, classify, AI pre-send, POSTs). */
export const mcdoFormSend = defineHeartbeatCron({
  key: 'mcdo-form-send',
  label: 'McDo form sender',
  schedule: '* * * * *',
  defaultStaleHours: 1,
})

/** Master sheet check (Vercel cron, daily 22:00 UTC = 06:00 PHT): reads the Google master sheet and publishes its differences from the app. 26h = daily + 2h slack. */
export const masterSheetCheck = defineHeartbeatCron({
  key: 'master-sheet-check',
  label: 'Master sheet check',
  schedule: '0 22 * * *',
  defaultStaleHours: 26,
})

export const MONITORED_CRONS: MonitoredCron[] = [
  ddoAutomation,
  mcdoImportReminder,
  trainingRecertSnapshot,
  guardRequestsMaterialize,
  processNotificationEmails,
  emailRetry,
  disciplineNoticeSweep,
  arrivalSoundoffSweep,
  awolDetectionSweep,
  awolUnverifiedSweep,
  awolBatchReminder,
  cronDarCheckDeadlines,
  // Phase 2b:
  manhourPeriodSnapshot,
  mcdoShiftSnapshot,
  coverageHealthRefresh,
  cleanupOrphanStorage,
  selfieRetention,
  convertMediaLinks,
  renewalScanSweep,
  shareTokenPurge,
  emailDeliveryPurge,
  expiringDocumentsSweep,
  doc201PromiseSweep,
  trainingStuckSweep,
  trainingRecertSweep,
  trainingRetroSweep,
  websiteLeadsDispatch,
  websiteLeadsDigest,
  staleGeocodeRetry,
  manhourDriftDigest,
  darNotFiledDigest,
  supervisorDailySummary,
  dmcDriftSweep,
  detachmentAutoClose,
  payrollPeriodAutoClose,
  dataCompletenessDigest,
  ciOpsDigest,
  deploymentStatsWeeklyDigest,
  medicalDocsDigest,
  onDutyGuardCodeDigest,
  slotLinkRematchDigest,
  websiteSurveyReminders,
  disciplineStalledNudge,
  borrowedAutoReturn,
  refreshConsecutiveStreaks,
  sevenDayReconcile,
  sevenDayReconcileFull,
  sevenDayHourly,
  computeDarRosterSnapshotNightly,
  masterSheetCheck,
  demandDailySnapshot,
  snapshotKpisDaily,
  doc201FreezeExpiredHistory,
  rateLimitBucketsCleanup,
  guardRequestAccessLogRetention,
  cronRunDetailsRetention,
  websiteLeadsTrashRetention,
  applicantsDayClose,
  dtrFlagsDrain,
  soundoffDtrDivergence,
  saOpenDutyNudge,
  dmcSignedOverdue,
  sevenDayDeliver,
  saPayrollPeriodDigest,
  saPayrollUnsubmittedDigest,
  cronHealthDigest,
  idofPaperTrailNudge,
  idofAccountingWaiting,
  postInspectionsAutomation,
  accessibilityNudge,
  augmentationAutocomplete,
  experienceDrainWatch,
  experienceDrainRecalibrate,
  doc201ImportReminder,
  doc201UnfinishedImport,
  beyond12InitialOverdue,
  experienceMilestoneNudge,
  aoTrainingGapDigest,
  deploymentStatsDaily,
  unmannedMaterialize,
  travelGradesDaily,
  travelFlaggedDigest,
  guardFatigueAlert,
  guardFatigueDigest,
  doc201BacklogDigest,
  dbRollbackRatio,
  aiGrammarBatchSubmit,
  aiGrammarBatchCollect,
  mcdoFormSend,
]
