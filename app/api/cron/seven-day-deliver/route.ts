// app/api/cron/seven-day-deliver/route.ts
// Vercel cron, every 15 minutes: delivers the 7th-Day Duty in-app notices from the event log (seven_day_deliver), then sends the email copy of the kinds an admin turned
// email on for (none by default). Bearer auth, admin-client guard, heartbeat and run-outcome recording live in withCronHealth. A failed or given-up group and per-email
// failures do NOT throw (the run itself succeeded; they retry next run): they mark the run degraded.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { sevenDayDeliver } from '@/lib/cron-health/registry'
import { deliverSevenDayNotices, sweepSevenDayEmails } from '@/lib/seven-day/deliver-run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(sevenDayDeliver, async (sb) => {
  const delivered = await deliverSevenDayNotices(sb)
  const emails = await sweepSevenDayEmails(sb)
  const problems: string[] = []
  if (delivered.errors.length > 0) problems.push(`a delivery group failed (${delivered.errors[0]})`)
  if (delivered.gave_up > 0) problems.push(`${delivered.gave_up} group(s) given up after 5 attempts`)
  if (emails.failed > 0) problems.push(`${emails.failed} email send(s) failed`)
  return {
    events: delivered.events, notices: delivered.notices, skipped_backlog: delivered.skipped_backlog, skipped_disabled: delivered.skipped_disabled,
    gave_up: delivered.gave_up, emails_sent: emails.sent, emails_failed: emails.failed, emails_skipped: emails.skipped,
    ...(problems.length > 0 ? { degraded: true, degraded_detail: `${problems.join('; ')} — retried next run` } : {}),
  }
})
