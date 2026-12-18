'use server'

// app/dashboard/admin/deployment/statistics/monthly-pdf/actions.ts
// "Email me this PDF": the same monthly report the route downloads (buildMonthlyPdf), sent ONLY to the caller's own
// profile address. There is no recipient argument on purpose: the button can never mail the report to anyone else.
// Gate = the route's: requireAdminSection('deployment') + isAdmin; a denial throws (h13), it is not a result.
// One press per caller per 10 minutes (claimEmailThrottle, released when nothing was sent) and at most stats_email_self per hour (gate, after the authorization). Failures answer with fixed
// texts, never exception or provider text (h34).

import { requireAdminSection } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { buildMonthlyPdf, resolveReportDept } from '@/lib/deployment-stats/monthly-pdf-build'
import { resolveReportMonth } from '@/lib/deployment-stats/monthly-report'
import { sendEmail } from '@/lib/notifications/email'
import { escapeHtml } from '@/lib/notifications/email-body-lines'
import { claimEmailThrottle, releaseEmailThrottle, throttleClaimKey } from '@/lib/notifications/email-throttle'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'

const EMAIL_KIND = 'deployment_stats.monthly_pdf'
const RESOURCE_TYPE = 'deployment_stats_monthly_pdf'
const COOLDOWN_SECONDS = 10 * 60
/** Mail providers cap a message near 40 MB, but a PDF this size is a download, not an email. */
const MAX_PDF_BYTES = 3 * 1024 * 1024

const TEXT = {
  month: 'Choose a month from January 2026 to this month.',
  dept: 'Choose a department from the list.',
  cooldown: 'You asked for a copy a moment ago. Try again in a few minutes.',
  noAddress: 'Your account has no email address.',
  paused: 'Email sending is paused right now.',
  failed: "Couldn't send the PDF. Try again in a minute.",
  tooLarge: 'The PDF is too large to email; download it instead.',
} as const

export type EmailMonthlyPdfResult = { ok: true; data: { to: 'self' } } | { error: string }

export async function emailMonthlyPdfToMe(input: { month: string; dept: string | null }): Promise<EmailMonthlyPdfResult> {
  const access = await requireAdminSection('deployment')
  // Before any read: requireAdminSection also admits a classified non-admin.
  if (!access.isAdmin) throw new Error('Only admins can email the monthly report.')

  // Per-user wall (stats_email_self) after the authorization and before any read, claim or build: a refusal builds and sends nothing.
  const limit = await gate('stats_email_self', `user:${access.userId}`, { userId: access.userId, resourceType: RESOURCE_TYPE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'stats_email_self').message }

  const today = getRequestTodayPHT()
  // Cheap checks first: a bad month or scope must not burn the cooldown or render a PDF.
  const month = typeof input?.month === 'string' ? resolveReportMonth(input.month, today) : ({ error: 'invalid_month' } as const)
  if ('error' in month) return { error: TEXT.month }
  const dept = resolveReportDept(typeof input.dept === 'string' ? input.dept : null)
  if ('error' in dept) return { error: TEXT.dept }

  const sb = await createClient()
  const { data: profile, error: profileErr } = await sb.from('profiles').select('email').eq('id', access.userId).maybeSingle()
  if (profileErr) {
    console.error('[deployment-stats] email monthly pdf: profile read failed', profileErr)
    return { error: TEXT.failed }
  }
  const to = (profile as { email: string | null } | null)?.email?.trim()
  if (!to) return { error: TEXT.noAddress }

  const claimKey = throttleClaimKey('admin', EMAIL_KIND, to)
  if (!(await claimEmailThrottle(claimKey, COOLDOWN_SECONDS))) return { error: TEXT.cooldown }
  // From here every non-send path hands the slot back, so a failed attempt does not lock the caller out for 10 minutes.
  const fail = async (error: string) => {
    await releaseEmailThrottle(claimKey)
    return { error }
  }

  let pdf: Awaited<ReturnType<typeof buildMonthlyPdf>>
  try {
    pdf = await buildMonthlyPdf({ month: month.month, dept: dept.key, today, nowIso: new Date(getRequestNow()).toISOString() })
  } catch (e) {
    console.error('[deployment-stats] email monthly pdf: build failed', e)
    return fail(TEXT.failed)
  }
  if ('error' in pdf) return fail(pdf.error === 'invalid_month' ? TEXT.month : TEXT.dept)
  if (pdf.buffer.byteLength > MAX_PDF_BYTES) return fail(TEXT.tooLarge)

  const resourceId = dept.key === null ? month.month : `${month.month}:${dept.key}`
  const label = escapeHtml(month.label)
  const sent = await sendEmail({
    to,
    subject: `Deployment statistics: ${month.label}`,
    html: `<p>Here is the Deployment statistics monthly report for ${label}${dept.key === null ? '' : ` (${escapeHtml(dept.key)} KPIs)`}, attached as a PDF.</p>` +
      '<p>You asked for this copy from the Statistics page. It was sent only to you.</p>',
    attachments: [{ filename: pdf.filename, content: pdf.buffer.toString('base64') }],
    log: { source: 'admin', kind: EMAIL_KIND, resourceType: RESOURCE_TYPE, resourceId },
  })
  if (!sent.ok) {
    console.error('[deployment-stats] email monthly pdf: send failed', { suppressed: sent.suppressed ?? null })
    return fail(sent.suppressed === 'paused' || sent.suppressed === 'email_disabled' ? TEXT.paused : TEXT.failed)
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deployment_stats.monthly_pdf_emailed,
    resourceType: RESOURCE_TYPE,
    resourceId,
    metadata: { month: month.month, dept: dept.key, bytes: pdf.buffer.byteLength },
  }).catch(() => {})

  return { ok: true, data: { to: 'self' } }
}
