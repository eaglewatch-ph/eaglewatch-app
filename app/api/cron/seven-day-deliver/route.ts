// app/api/cron/seven-day-deliver/route.ts
// Vercel cron, every 15 minutes: delivers the 7th-Day Duty in-app notices from the event log (seven_day_deliver), tells each site's SA about guards on day 6 of straight
// duty (seven_day_notify_upcoming), then sends the email copy of the kinds an admin turned email on for (none by default; a queued one that is no longer true is settled unsent). How many of the
// day-6 guards are at a site with no SA login is in the run result and stored for the Cron Health row: information, never a degraded run. Bearer auth, admin-client guard, heartbeat and run-outcome recording live in withCronHealth. An erroring group and per-email
// errors do NOT throw (the run itself succeeded): they mark the run degraded. An erroring group is retried next run, an email error on a later run (30 min to 12 h apart, 5 sends at most); a GIVEN-UP group (5 attempts) is skipped for good.
// An error in the day-6 notices also only degrades the run (retried next run): the delivery before it and the emails after it still happen.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { SEVEN_DAY_NO_SA_KEY, sevenDayDeliver } from '@/lib/cron-health/registry'
import { deliverSevenDayNotices, notifyUpcoming, sweepSevenDayEmails } from '@/lib/seven-day/deliver-run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(sevenDayDeliver, async (sb) => {
  const delivered = await deliverSevenDayNotices(sb)
  const problems: string[] = []
  let upcoming: Awaited<ReturnType<typeof notifyUpcoming>> | null = null
  try {
    upcoming = await notifyUpcoming(sb)
  } catch (e) {
    console.error('[cron/seven-day-deliver] day-6 notices errored', e)
    problems.push('the day-6 notices errored, retried next run')
  }
  // best effort, and only with a count in hand: an errored run leaves the stored one alone
  if (upcoming) {
    try {
      const { error } = await sb.from('app_settings').upsert({ key: SEVEN_DAY_NO_SA_KEY, value: String(upcoming.no_sa) }, { onConflict: 'key' })
      if (error) throw new Error('storing the no-SA count errored')
    } catch {
      console.error('[cron/seven-day-deliver] no-SA count not stored')
    }
  }
  const emails = await sweepSevenDayEmails(sb)
  if (delivered.errors.length > 0) problems.push(`a delivery group errored (${delivered.errors[0]}), retried next run`)
  if (delivered.gave_up > 0) {
    const ids = [...new Set(delivered.gave_up_events)].slice(0, 10).join(', ')
    problems.push(`${delivered.gave_up} group(s) given up after 5 attempts and skipped, NOT retried (first event ids ${ids || 'unknown'} in seven_day_events; the notices for them were never sent)`)
  }
  // a given-up send is in `failed` too: only the ones still queued are "retried later"
  if (emails.failed - emails.gave_up > 0) problems.push(`${emails.failed - emails.gave_up} email send(s) errored, retried later (30 min to 12 h apart)`)
  if (emails.gave_up > 0) problems.push(`${emails.gave_up} email(s) given up after 5 failed sends and NOT retried (see the Email Activity Log)`)
  return {
    events: delivered.events, notices: delivered.notices, skipped_backlog: delivered.skipped_backlog, skipped_disabled: delivered.skipped_disabled,
    gave_up: delivered.gave_up, upcoming_notices: upcoming?.notices ?? 0, upcoming_guards: upcoming?.guards ?? 0, upcoming_no_sa: upcoming?.no_sa ?? 0, emails_sent: emails.sent, emails_failed: emails.failed, emails_gave_up: emails.gave_up, emails_skipped: emails.skipped,
    ...(problems.length > 0 ? { degraded: true, degraded_detail: problems.join('; ') } : {}),
  }
})
