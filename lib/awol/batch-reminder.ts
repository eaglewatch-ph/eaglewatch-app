// lib/awol/batch-reminder.ts
// Pure decision logic for the AWOL weekly-batch behind-schedule reminder.
// Shared by the cron route (app/api/cron/awol-batch-reminder) AND the
// dashboard anomaly rule (rules/awol-batch-behind) so the two surfaces can
// never drift. No server imports → unit-testable. Dates are PHT calendar
// strings (YYYY-MM-DD).

export const BATCH_REMINDER_KIND = 'awol.batch_reminder'
export const BATCH_REMINDER_ENABLED_KEY = 'awol.batch_reminder.enabled'
export const BATCH_REMINDER_START_DAY_KEY = 'awol.batch_reminder.start_day'
export const BATCH_REMINDER_CURSOR_KEY = 'awol.batch_reminder.last_nudged_on'

/** 3 = Wednesday (ISO: 1=Mon … 5=Fri). */
export const DEFAULT_START_DAY = 3

/** Only the literal 'false' disables — a missing/blank key means enabled
 *  (matches the migration seed 'true' and the getAwolSettings default). */
export function parseBatchReminderEnabled(raw: string | null | undefined): boolean {
  return (raw ?? 'true').trim() !== 'false'
}

/** Weekday the reminder window opens, 1=Mon … 5=Fri. Out-of-range/garbage → Wednesday. */
export function parseBatchReminderStartDay(raw: string | null | undefined): number {
  const n = Number.parseInt((raw ?? '').trim(), 10)
  if (!Number.isFinite(n) || n < 1 || n > 5) return DEFAULT_START_DAY
  return n
}

/** ISO day-of-week for a PHT calendar date: 1=Mon … 7=Sun. Noon-UTC anchor
 *  (house idiom, see getMondayOfWeek) so the DOW is stable in any runtime TZ. */
export function isoDayOfWeek(date: string): number {
  const dow = new Date(date + 'T12:00:00Z').getUTCDay() // 0=Sun
  return dow === 0 ? 7 : dow
}

/** getCurrentBatch(weekOf)?.status ?? null — null covers both "no batch row"
 *  and "cancelled" (getCurrentBatch filters cancelled out); both mean unhandled. */
export type BatchStatus = 'draft' | 'approved' | 'printed' | null

export type BatchReminderInput = {
  today: string                 // todayPHT()
  startDay: number              // 1–5 (parseBatchReminderStartDay)
  enabled: boolean              // parseBatchReminderEnabled
  batchStatus: BatchStatus
  dueCount: number              // computeWhoIsDue(...).length
  lastNudgedOn: string | null   // daily dedup cursor ('' normalized to null by caller)
}

export type BatchReminderSkip = {
  fire: false
  reason:
    | 'disabled'            // ┐ the four PRE-QUERY reasons: decidable from
    | 'weekend'             // │ settings/date/cursor alone — the cron route
    | 'before_start_day'    // │ evaluates them with sentinel data BEFORE the
    | 'already_nudged_today'// ┘ batch/due queries and reports {skipped:true}
    | 'nothing_due'
    | 'batch_handled'
}
export type BatchReminderFire = {
  fire: true
  priority: 'medium' | 'high'
  daysLeft: number       // days until the Friday mail deadline (0 on Friday)
  deadlineDay: boolean
}
export type BatchReminderDecision = BatchReminderSkip | BatchReminderFire

export function decideBatchReminder(input: BatchReminderInput): BatchReminderDecision {
  if (!input.enabled) return { fire: false, reason: 'disabled' }
  const dow = isoDayOfWeek(input.today)
  if (dow > 5) return { fire: false, reason: 'weekend' }
  if (dow < input.startDay) return { fire: false, reason: 'before_start_day' }
  if (input.lastNudgedOn && input.lastNudgedOn === input.today) {
    return { fire: false, reason: 'already_nudged_today' }
  }
  if (input.dueCount === 0) return { fire: false, reason: 'nothing_due' }
  if (input.batchStatus === 'approved' || input.batchStatus === 'printed') {
    return { fire: false, reason: 'batch_handled' }
  }
  // Escalate by distance to the Friday deadline, not by weekday name (R2) —
  // survives a Monday start day. ≥2 days out = medium; final 2 days = high.
  const daysLeft = 5 - dow
  return { fire: true, priority: daysLeft >= 2 ? 'medium' : 'high', daysLeft, deadlineDay: daysLeft === 0 }
}

export function buildReminderMessage(args: {
  dueCount: number
  weekOf: string
  deadline: string       // approvalDeadline(weekOf)
  daysLeft: number
  deadlineDay: boolean
  batchStatus: BatchStatus
  riderCount?: number               // queued re-mails riding this batch
  unresolvedReturnedCount?: number  // open follow-up queue size
}): { title: string; body: string } {
  const n = args.dueCount
  const title = `Weekly AWOL batch behind — ${n} guard${n === 1 ? '' : 's'} due, not yet approved`
  const state = args.batchStatus === 'draft'
    ? 'A draft batch exists but has not been approved.'
    : 'No batch has been started for this week.'
  const pointer = 'Open AWOL Notices → Weekly Batch.'
  const lead = args.deadlineDay
    ? `Letters mail TODAY (${args.deadline}). ${state}`
    : `${state} Approve by Friday ${args.deadline} (${args.daysLeft} day${args.daysLeft === 1 ? '' : 's'} left).`
  const extras: string[] = []
  if (args.riderCount && args.riderCount > 0) extras.push(`${args.riderCount} re-mail(s) ride this batch.`)
  if (args.unresolvedReturnedCount && args.unresolvedReturnedCount > 0) {
    extras.push(`Also: ${args.unresolvedReturnedCount} returned letter(s) unresolved.`)
  }
  const body = [lead, ...extras, pointer].join(' ')
  return { title, body }
}
