// app/api/cron/process-notification-emails/route.ts
//
// Vercel-Cron worker that fires the email channel for notifications inserted
// by the SQL cron RPC (which can't make HTTP calls from Postgres). Every 15
// minutes: SELECT up to 50 unsent notifications of cron-only kinds
// (request_materialized, request_auto_returned) oldest-first; for each, build
// the template + send via Resend, then stamp email_sent_at so the next run
// skips it. Stamp also when the recipient has no email on file — there's
// nothing to retry. Short-circuit (and stamp everything) when
// EMAIL_NOTIFICATIONS_ENABLED is off or RESEND_API_KEY is missing outside
// production, so disabled-email envs don't accumulate a backlog. A missing key
// IN production is an outage, not a switch-off: rows stay queued and each send fails.
//
// Idempotent: the partial index + email_sent_at guard mean re-running before
// the previous batch finished is safe, and a row is CLAIMED (claim-email-send.ts: a conditional
// lease on email_retry_at) right before its send, so two overlapping runs that read the same row
// send it once: the run that loses the claim sends nothing and counts the row as skipped (the
// total still adds up; nothing is stamped or charged). A claim that errors sends nothing either
// and counts as failed (the row is read again next run). Bearer auth, admin-client guard,
// heartbeat, and run-outcome recording live in withCronHealth. Per-email
// failures (failed > 0) deliberately do NOT throw — the run itself succeeded;
// they mark the run `degraded` (non-paging amber on Cron Health, drill-through
// to the Email Activity Log) and are retried next run.

import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { processNotificationEmails } from '@/lib/cron-health/registry'
import { sendEmail } from '@/lib/notifications/email'
import { outboxOutcome } from '@/lib/notifications/outbox-outcome'
import { logEmailSend } from '@/lib/notifications/email-log'
import { emailableKindsForRows } from '@/lib/notifications/emailable-kinds'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { buildEmailContent, type EmailTemplateRequest } from '@/lib/notifications/templates'
import { notificationIdempotencyKey } from '@/lib/notifications/idempotency'
import { MAX_EMAIL_ATTEMPTS, emailRetryDueFilter } from '@/lib/notifications/email-retry-policy'
import { recordEmailFailure } from '@/lib/notifications/record-email-failure'
import { claimEmailSend, releaseEmailClaim } from '@/lib/notifications/claim-email-send'
import type { NotificationKind, GuardRequestRow } from '@/lib/guard-requests/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const BATCH_LIMIT = 50
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SbAny = any

// Shape of the joined SELECT below. Permissive on guard/detachment joins —
// they can all be null if the related row was deleted.
type PendingRow = {
  id: string
  recipient_id: string
  kind: NotificationKind
  related_request_id: string | null
  payload: Record<string, unknown> | null
  created_at: string
  email_attempts: number | null
  guard_requests:
    | (Pick<GuardRequestRow, 'id' | 'request_type' | 'start_date' | 'end_date' | 'status'> & {
        employees: { full_name: string | null } | null
        detachments: { name: string | null } | null
      })
    | null
}

const CRON_KINDS = ['request_materialized', 'request_auto_returned']

// Stamp EVERY unsent row of the given kinds, whatever its retry state: a row parked for a retry must not outlive an email switch-off and go out when the switch is turned back on
// (the seven-day sweep does the same). Returns how many rows it stamped.
async function stampUnsent(sbAny: SbAny, kinds: string[]): Promise<number> {
  const { data, error } = await sbAny
    .from('notifications')
    .update({ email_sent_at: new Date().toISOString() })
    .is('email_sent_at', null)
    .in('kind', kinds)
    .select('id')
  if (error) throw new Error(error.message)
  return ((data ?? []) as unknown[]).length
}

export const GET = withCronHealth(processNotificationEmails, async (sbAny) => {
  // Email-disabled short-circuit: stamp everything so the backlog never grows
  // in a non-emailing env. One UPDATE, not N. Still a successful run.
  // (same condition as the seven-day sweep: a missing key in production is a plain retryable failure)
  const emailOff =
    process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true' ||
    (!process.env.RESEND_API_KEY && process.env.NODE_ENV !== 'production')
  if (emailOff) {
    const stamped = await stampUnsent(sbAny, CRON_KINDS)
    if (stamped > 0) {
      console.log(
        '[cron/process-notification-emails] email disabled — stamped',
        stamped,
        'rows without sending',
      )
    }
    return {
      sent: 0,
      failed: 0,
      skipped: stamped,
      total: stamped,
      reason: 'email_disabled',
    }
  }

  // Per-kind registry check: suppress kinds whose email channel is disabled.
  // Matches the global-off bulk-stamp path so suppressed rows don't retry forever.
  // strict resolver: a failed registry read throws and the rows stay queued, instead of reading as "email off" and stamping the backlog
  const emailable = await emailableKindsForRows(CRON_KINDS, (k) => getNotificationMetaStrict('personal', k))
  const suppressedKinds = CRON_KINDS.filter((k) => !emailable.has(k))
  const suppressedCount = suppressedKinds.length > 0 ? await stampUnsent(sbAny, suppressedKinds) : 0

  const sendKinds = CRON_KINDS.filter((k) => emailable.has(k))
  // both kinds off: nothing left to read (an empty IN list is not worth a query)
  const { data: pendingData, error: selectError } = sendKinds.length === 0 ? { data: [], error: null } : await sbAny
    .from('notifications')
    .select(
      'id, recipient_id, kind, related_request_id, payload, created_at, email_attempts,' +
        ' guard_requests!related_request_id(id, request_type, start_date, end_date, status,' +
        ' employees!subject_guard_id(full_name),' +
        ' detachments!detachment_id(name))',
    )
    .is('email_sent_at', null)
    .in('kind', sendKinds)
    // a row whose send failed is parked (email_attempts / email_retry_at, email-retry-policy.ts): rows at the attempt limit or not yet due are not read, and fresh rows
    // come before retried ones, so failing rows can no longer fill the batch and block every newer email
    .lt('email_attempts', MAX_EMAIL_ATTEMPTS)
    .or(emailRetryDueFilter(new Date()))
    .order('email_attempts', { ascending: true })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(BATCH_LIMIT)

  // Mid-body error-return converted to a throw (recorded as a failed run) —
  // returning it would come back {ok:true,...} and record a success.
  if (selectError) throw new Error(selectError.message)

  const toSend: PendingRow[] = (pendingData ?? []) as PendingRow[]

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const inboxUrl = appUrl + '/dashboard/notifications'

  let sent = 0
  let failed = 0
  let skipped = suppressedCount
  let gaveUp = 0

  // profiles!recipient_id can't be embedded (recipient_id FKs auth.users, not
  // profiles; PostgREST can't traverse the auth schema), so fetch emails in a
  // second query. BATCH_LIMIT=50 keeps the id list well under URL limits.
  const recipientIds = [...new Set(toSend.map((r) => r.recipient_id))]
  const emailById = new Map<string, string | null>()
  if (recipientIds.length > 0) {
    const { data: profileRows, error: profErr } = await sbAny
      // pii-read: service-role — cron route: withCronHealth checks the cron secret and passes the service-role client
      .from('profiles')
      .select('id, email')
      .in('id', recipientIds)
    if (profErr) throw new Error(profErr.message)
    for (const p of (profileRows ?? []) as { id: string; email: string | null }[]) emailById.set(p.id, p.email)
  }

  for (const n of toSend) {
    // No email on file — stamp anyway so we don't keep retrying.
    const email = emailById.get(n.recipient_id)
    if (!email) {
      skipped++
      await logEmailSend({ to: `(user ${n.recipient_id ?? n.id})`, source: 'personal', kind: n.kind, status: 'suppressed', reason: 'no_address' })
      await sbAny
        .from('notifications')
        .update({ email_sent_at: new Date().toISOString() })
        .eq('id', n.id)
      continue
    }
    // Related request was hard-deleted between insert and now. Can't build a
    // meaningful body — stamp to drop from queue.
    if (!n.guard_requests) {
      skipped++
      await sbAny
        .from('notifications')
        .update({ email_sent_at: new Date().toISOString() })
        .eq('id', n.id)
      continue
    }

    const templateRequest: EmailTemplateRequest = {
      id: n.guard_requests.id,
      request_type: n.guard_requests.request_type,
      start_date: n.guard_requests.start_date,
      end_date: n.guard_requests.end_date,
      status: n.guard_requests.status,
      guard_full_name: n.guard_requests.employees?.full_name ?? null,
      detachment_name: n.guard_requests.detachments?.name ?? null,
      supervisor_full_name: null,
      admin_note: null,
    }
    // A keyed row also stores the time its unsubscribe tokens were signed at; signing with it makes this html identical to the inline one.
    const keyBase = typeof n.payload?.email_key_base === 'string' ? n.payload.email_key_base : ''
    const signedAt = typeof n.payload?.email_signed_at === 'string' ? Date.parse(n.payload.email_signed_at) : NaN
    const keyed = keyBase !== '' && Number.isFinite(signedAt)
    const { subject, html } = buildEmailContent(
      n.kind,
      n.payload ?? {},
      templateRequest,
      inboxUrl,
      n.recipient_id,
      appUrl,
      keyed ? signedAt : undefined,
    )
    // A row the inline fan-out wrote for a keyed event carries the base of the key its inline email used. Re-sending it under the same key (same
    // subject / html / address, so the same hash) lets the provider collapse the copy when the inline send was in fact accepted but its reply or
    // its email_sent_at stamp was lost. These two kinds render from the request type, end date and payload only, which the stored row and the
    // joined request carry, so the render matches the inline one. A row without a base and signing time (the SQL cron RPC's rows) is sent without a key, as before.
    // claim the row first: the run that loses the claim (another run holds or delivered the row) sends nothing; a claim that errors sends nothing and leaves the row for the next run
    const claim = await claimEmailSend(sbAny, n)
    if (claim.status === 'lost') {
      skipped++
      continue
    }
    if (claim.status === 'error') {
      failed++
      continue
    }
    const result = await sendEmail({
      to: email,
      subject,
      html,
      log: { source: 'personal', kind: n.kind },
      throttle: { source: 'personal', kind: n.kind },
      ...(keyed ? { idempotencyKey: notificationIdempotencyKey(keyBase, n.recipient_id, subject, html, email) } : {}),
    })
    const outcome = outboxOutcome(result)
    if (outcome.bucket === 'sent') sent++
    else if (outcome.bucket === 'skipped') skipped++
    else {
      failed++
      // Don't stamp on failure — retry later (30 min, 2 h, 6 h, 12 h; the 5th
      // failure gives up). (If Resend is having a bad day we'll catch up.)
      console.error(
        '[cron/process-notification-emails] send failed',
        { notificationId: n.id, error: result.ok ? undefined : result.error },
      )
      // a missing key is an outage, not this row's fault: charge no attempt, so the five are not used up (the run still counts the failure)
      if (process.env.RESEND_API_KEY) {
        if ((await recordEmailFailure(sbAny, n)).gaveUp) gaveUp++
      } else {
        await releaseEmailClaim(sbAny, n, claim.lease)
      }
    }
    if (outcome.stamp) {
      await sbAny
        .from('notifications')
        .update({ email_sent_at: new Date().toISOString() })
        .eq('id', n.id)
    }
  }

  // Per-email failures don't throw (the run succeeded; failed sends retry later) — but they DO mark the run degraded so the fleet page shows amber
  // with a drill-through to the failed sends (reserved keys, withCronHealth).
  const retrying = failed - gaveUp
  return {
    sent,
    failed,
    skipped,
    gave_up: gaveUp,
    total: toSend.length + suppressedCount,
    ...(failed > 0 || gaveUp > 0
      ? {
          degraded: true,
          degraded_detail: [
            retrying > 0 ? `${retrying} of ${sent + failed} email send${sent + failed === 1 ? '' : 's'} failed — retrying later` : '',
            gaveUp > 0 ? `${gaveUp} email${gaveUp === 1 ? '' : 's'} given up after ${MAX_EMAIL_ATTEMPTS} failed sends and not retried` : '',
          ].filter(Boolean).join('; '),
        }
      : {}),
  }
})
