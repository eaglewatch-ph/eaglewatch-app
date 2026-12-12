// Pure decision logic for the DDO automation cron. Caller passes today's PHT
// date string; no timezone work happens here (keeps it deterministic + tested).
import { dayOfMonth } from './compliance'

/** Max createDetachmentDdo calls per cron autogen run — bounds wall-clock under
 *  the route's 300s maxDuration. Remaining sites drain on subsequent daily runs
 *  (generated sites flip to 'current', so the non-current set shrinks). */
export const DDO_AUTOGEN_MAX_PER_RUN = 150

/** True when today's PHT day-of-month equals the configured day. */
export function isConfiguredDay(today: string, day: number): boolean {
  return dayOfMonth(today) === day
}

/** Auto-generate runs when enabled, on OR AFTER the configured day, once per day.
 *  The cron caps each run at DDO_AUTOGEN_MAX_PER_RUN; later days drain the rest. */
export function shouldRunAutogen(opts: {
  enabled: boolean
  today: string
  autogenDay: number
  lastRunDate: string | null
}): boolean {
  return (
    opts.enabled &&
    dayOfMonth(opts.today) >= opts.autogenDay &&
    opts.lastRunDate !== opts.today
  )
}

/** The overdue digest fires on the cutoff day, once per day. The caller still
 *  checks that at least one detachment is non-current before sending. */
export function shouldFireDigest(opts: {
  today: string
  dueDay: number
  lastFiredDate: string | null
}): boolean {
  return isConfiguredDay(opts.today, opts.dueDay) && opts.lastFiredDate !== opts.today
}

/** The post-cutoff second reminder fires on the configured reminder day (1–31;
 *  0 = disabled), once per day. The caller still checks ≥1 non-current site. */
export function shouldFireReminder(opts: {
  today: string
  reminderDay: number
  lastReminderDate: string | null
}): boolean {
  return (
    opts.reminderDay >= 1 &&
    isConfiguredDay(opts.today, opts.reminderDay) &&
    opts.lastReminderDate !== opts.today
  )
}

/** The cron stamps `ddo.autogen.last_run_date = today` only when a run drained
 *  everything OR made no progress (all-failing / empty). When a run capped with
 *  sites still remaining AND generated at least one, leave the cursor unstamped
 *  so the next 6h invocation continues the drain. */
export function shouldStampAutogenDone(opts: {
  remainingNonCurrent: number
  generatedThisRun: number
}): boolean {
  return opts.remainingNonCurrent === 0 || opts.generatedThisRun === 0
}
