// app/api/cron/website-survey-reminders/route.ts
// Daily: for each inquiry whose scheduled site survey is within LEAD_DAYS,
// drop a global admin-bell row + email the assignee (fallback: client inboxes)
// with an .ics attachment, then stamp meta.survey_reminded_for to dedup.
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live
// in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { websiteSurveyReminders } from '@/lib/cron-health/registry'
import { sendEmail } from '@/lib/notifications/email'
import { recipientsFor, LeadRecipientsConfigError } from '@/lib/website-leads/recipients'
import { surveyReminderEmail } from '@/lib/website-leads/emails'
import { buildSurveyIcs } from '@/lib/website-leads/ics'
import { selectSurveysDue } from '@/lib/website-leads/survey'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const LEAD_DAYS = 1
const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

export const GET = withCronHealth(websiteSurveyReminders, async (sb) => {
  const emailEnabled = process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' && !!process.env.RESEND_API_KEY

  const nowIso = new Date().toISOString()
  const today = todayPHT()

  const { data: rows, error } = await sb
    .from('website_inquiries')
    .select('id, company, contact_person, email, assigned_to, site_details, meta')
    .not('meta->survey', 'is', null)
    .order('created_at', { ascending: true })
    .limit(500)
  if (error) throw new Error(error.message)
  if ((rows ?? []).length === 500) console.warn('[survey-reminders] hit 500-row cap — some scheduled surveys may be skipped')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const due = selectSurveysDue((rows ?? []).map((r: any) => ({ id: r.id, meta: r.meta })), { today, leadDays: LEAD_DAYS })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byId = new Map<string, any>((rows ?? []).map((r: any) => [r.id, r]))

  let notified = 0, emailed = 0, failed = 0
  let missingEnvKey: string | null = null
  let unsentForEnv = false
  for (const d of due) {
    const inq = byId.get(d.id)
    if (!inq) continue

    // assignee email (fallback: client-list inboxes)
    let assigneeEmail: string | null = null
    if (inq.assigned_to) {
      // pii-read: service-role — cron route: withCronHealth checks the cron secret and passes the service-role client
      const { data: prof } = await sb.from('profiles').select('email').eq('id', inq.assigned_to).maybeSingle()
      assigneeEmail = prof?.email ?? null
    }
    // No assignee and no env list: still write the admin-bell row below, but send no email and leave the reminder unstamped.
    let recipients: string[] = []
    let recipientsMissing = false
    if (assigneeEmail) recipients = [assigneeEmail]
    else {
      try {
        recipients = recipientsFor('inquiry')
      } catch (error) {
        if (!(error instanceof LeadRecipientsConfigError)) throw error
        console.error('[survey-reminders] recipients not configured — bell row written, no email, reminder not stamped', { inquiryId: inq.id, envKey: error.envKey })
        recipientsMissing = true
        missingEnvKey = error.envKey
      }
    }

    const deepLink = `${APP_URL}/dashboard/admin/website-leads?tab=inquiries&row=${inq.id}`
    const whenLine = d.daysUntil === 0 ? 'today' : d.daysUntil === 1 ? 'tomorrow' : `in ${d.daysUntil} days`

    // 1) durable global admin-bell row (free-text type — no migration; v_admin_inbox falls back)
    const { error: bellErr } = await sb.from('admin_notifications').insert({
      type: 'website.survey_reminder',
      priority: 'medium',
      resource_type: 'website_inquiries',
      resource_id: inq.id,
      title: `Site survey ${whenLine} — ${inq.company ?? 'Prospect'}`,
      body: `${inq.contact_person ? inq.contact_person + ' · ' : ''}${d.date}${d.note ? ' · ' + d.note : ''}`,
      status: 'unread',
      payload: { resource_id: inq.id, deep_link: deepLink },
    })
    if (bellErr) { console.error('[survey-reminders] bell insert failed', { inquiryId: inq.id, error: bellErr }); failed++; continue }
    notified++

    // 2) best-effort email + .ics
    // No recipient list: report it like the dispatch route does and leave the reminder unstamped, so it is sent once the env is set.
    if (emailEnabled && recipientsMissing) { failed++; unsentForEnv = true; continue }
    if (emailEnabled) {
      const { subject, html } = surveyReminderEmail({
        company: inq.company ?? 'Prospect', contactPerson: inq.contact_person ?? null,
        date: d.date, note: d.note, daysUntil: d.daysUntil, inboxUrl: deepLink,
      })
      const ics = buildSurveyIcs({
        uid: `survey-${inq.id}@eaglewatch`, date: d.date,
        summary: `Site survey — ${inq.company ?? 'Prospect'}`,
        description: [d.note, inq.contact_person ? `Contact: ${inq.contact_person}` : null, inq.site_details].filter(Boolean).join('\n'),
        location: inq.site_details ?? undefined, dtstamp: nowIso,
      })
      const attachments = [{ filename: 'site-survey.ics', content: Buffer.from(ics, 'utf8').toString('base64') }]
      const results = await Promise.all(recipients.map((to: string) => sendEmail({ to, subject, html, attachments, log: { source: 'website', kind: 'website.survey_reminder', resourceType: 'website_inquiries', resourceId: inq.id } })))
      if (results.some((x) => x.ok)) emailed++
    }

    // 3) dedup stamp — fresh re-read minimizes the clobber window: this cron runs
    // at 09:00 PHT (business hours), so a concurrent admin meta edit is plausible.
    // Reading `inq.meta` snapshot from query-start would clobber any interleaved write.
    const { data: fresh } = await sb.from('website_inquiries').select('meta').eq('id', inq.id).maybeSingle()
    await sb.from('website_inquiries').update({ meta: { ...((fresh?.meta ?? inq.meta) ?? {}), survey_reminded_for: d.date } }).eq('id', inq.id)
  }

  // A missing recipient env is a misconfiguration a green run would hide: mark the run degraded (amber on Cron Health).
  return {
    today, due: due.length, notified, emailed, failed,
    ...(unsentForEnv ? { degraded: true, degraded_detail: `${missingEnvKey} is not set: survey reminder e-mails not sent` } : {}),
  }
})
