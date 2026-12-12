// lib/website-leads/applicant-comms.ts
// Best-effort applicant milestone notifications (PR6d-4). Server-only.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendSms } from '@/lib/sms/send'
import { sendEmail } from '@/lib/notifications/email'
import { applicantSmsBody } from './applicant-comms-content'
import { applicantStatusChangeEmail } from './emails'
import type { ApplicationStatus } from './transitions'
import type { ApplicantLang } from './applicant-status'

const STATUS_URL =
  (process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph') + '/applicant-status'

/** Best-effort milestone notification: SMS to mobile + email when present. Never throws. */
export async function notifyApplicantOnStatusChange(args: {
  applicationId: string
  to: ApplicationStatus
}): Promise<void> {
  try {
    const admin = createAdminClient()
    const { data: row } = await (admin as any)
      .from('website_applications')
      .select('full_name, mobile, email, lang')
      .eq('id', args.applicationId)
      .maybeSingle()
    if (!row) return

    const lang: ApplicantLang = row.lang === 'fil' ? 'fil' : 'en'
    const sends: Promise<unknown>[] = []

    // SMS to the submitted mobile (self-gated on sms_enabled / sms_api_key).
    if (row.mobile) {
      const body = applicantSmsBody({ fullName: row.full_name, statusKey: args.to, lang })
      sends.push(sendSms({ to: row.mobile, body }))
    }

    // Email to the submitted email when present (self-gated on EMAIL_NOTIFICATIONS_ENABLED).
    if (row.email) {
      const { subject, html } = applicantStatusChangeEmail({
        fullName: row.full_name,
        statusKey: args.to,
        lang,
        statusUrl: STATUS_URL,
      })
      sends.push(sendEmail({ to: row.email, subject, html, log: { source: 'website', kind: 'website.applicant_status', resourceType: 'website_applications', resourceId: args.applicationId } }))
    }

    // Fire both concurrently; swallow individual failures (best-effort).
    if (sends.length > 0) await Promise.allSettled(sends)
  } catch {
    // best-effort: swallow all errors so the caller's result is never affected
  }
}
