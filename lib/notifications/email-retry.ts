// lib/notifications/email-retry.ts
//
// Per-recipient retry queue for the notifier fan-outs (#2288). notifyAdmins / notifySupervisors resolve with "at least one recipient accepted"
// (the emailed-occurrence marker, the digest cadence and the cursor all key off that, and an accepted recipient must never be mailed twice), so
// a recipient whose own send FAILED used to be lost for good. When at least one recipient of a fan-out was accepted, the loop hands each
// (SendEmailArgs, SendEmailResult) pair to enqueueEmailRetry (when every send failed, a sender declared `allFailed: 'caller-retries'` is covered by
// its caller's own whole-notice retry and queues nothing; an `allFailed: 'queue'` one-shot sender queues them all, #3107); a failed, non-suppressed send is parked in public.email_retry_queue and the email-retry cron re-sends it with the same
// Idempotency-Key. The fan-outs' return values are unchanged.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SendEmailArgs, SendEmailResult } from './email'
import { notificationIdempotencyBasePrefix, notificationIdempotencyPrefix } from './idempotency'

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** A queued email is abandoned once it has failed this many retries (the row is deleted). */
export const MAX_RETRY_ATTEMPTS = 4

/** Backoff by number of failed attempts so far: first retry 15 min after the original failure, then 1 h, then 4 h (4 h from then on). */
const BACKOFF_MS = [15 * MINUTE_MS, HOUR_MS, 4 * HOUR_MS]

const DAILY_QUOTA = /daily_quota_exceeded|daily email sending quota/i
const MONTHLY_QUOTA = /monthly_quota_exceeded|monthly email sending quota/i

export type RetryPlan = { retry: true; at: Date } | { retry: false }

/** Pure: when to try again after a failed send, or `{ retry: false }` to give up.
 *  `attemptsSoFar` = failed attempts counting the one that just failed (0 for the fan-out's original send, 1 after the cron's first retry).
 *  - monthly provider quota: the account is out until the plan renews, so a retry cannot help: give up.
 *  - daily provider quota: wait for the provider's day to roll over. Resend's daily quota resets at 00:00 UTC (the provider's clock, not PHT:
 *    invariant #5's "PHT everywhere" does not apply to a third party's reset), plus 1 to 10 random minutes so a day's backlog does not hit
 *    the provider in the same instant.
 *  - anything else: the backoff table above. */
export function planEmailRetry(error: string, attemptsSoFar: number, now: Date, rand: () => number = Math.random): RetryPlan {
  if (attemptsSoFar >= MAX_RETRY_ATTEMPTS) return { retry: false }
  if (MONTHLY_QUOTA.test(error)) return { retry: false }
  if (DAILY_QUOTA.test(error)) {
    const nextUtcMidnight = Math.floor(now.getTime() / DAY_MS) * DAY_MS + DAY_MS
    return { retry: true, at: new Date(nextUtcMidnight + (1 + Math.floor(rand() * 10)) * MINUTE_MS) }
  }
  const delay = BACKOFF_MS[Math.min(attemptsSoFar, BACKOFF_MS.length - 1)]
  return { retry: true, at: new Date(now.getTime() + delay) }
}

/** Which of these recipients of a KEYED notice (idempotencyBase) already hold a row in the retry queue, pending or delivered and not yet expired (#3172)?
 *  The provider key hashes the rendered content, so a replay whose content drifted from the queued attempt gets a different key and the provider cannot
 *  collapse the two: the queue is the only place that still knows the first copy exists. One query on the key prefix `<truncated base>:`; a recipient
 *  counts when a row's key starts with that recipient's own `<truncated base>:<recipient id>:` AND the row is addressed to the recipient's CURRENT address
 *  (the worker finds the person by the stored address, so a copy queued for an address the profile no longer has is dropped there: that recipient must be sent). A failed read (or a missing queue) answers "none":
 *  the notice is sent as before. Never throws. */
export async function recipientsAlreadyQueued(base: string, recipients: { id: string; email: string }[]): Promise<Set<string>> {
  const found = new Set<string>()
  if (recipients.length === 0) return found
  const recipientIds = recipients.map((r) => r.id)
  try {
    const like = notificationIdempotencyBasePrefix(base, recipientIds).replace(/[\\%_]/g, (m) => `\\${m}`) + '%'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any).from('email_retry_queue')
      .select('idempotency_key, to_email').like('idempotency_key', like).gt('expires_at', new Date().toISOString())
    if (error) { console.error('[email-retry] queued-copy read failed', { error }); return found }
    const rows = (data ?? []) as { idempotency_key: string | null; to_email: string | null }[]
    for (const { id, email } of recipients) {
      const prefix = notificationIdempotencyPrefix(base, id)
      if (rows.some((r) => (r.idempotency_key ?? '').startsWith(prefix) && r.to_email === email)) found.add(id)
    }
  } catch (e) {
    console.error('[email-retry] queued-copy read failed', { error: e })
  }
  return found
}

/** Park a failed fan-out send for the email-retry cron. Call it with the exact args the fan-out loop used and the result sendEmail returned.
 *  Queues only a real failure of a labelled send: a `suppressed` result (throttle, master pause, daily reserve, feature flag off, missing key outside production) is a deliberate
 *  drop and is never retried; a send without a log source and kind has no row in the Email Activity Log to attribute the retry to; attachments
 *  are not stored; with the channel off (feature flag or provider key missing) there is nothing a retry could achieve and re-enabling it would
 *  flush a stale backlog. Never throws: queueing is best-effort and must not fail the notifier that called it (h14: constant message, ids only;
 *  h19: the insert's `.error` is inspected).
 *  `opts.expiresAt` is a delivery deadline tighter than the default 24 h (the lead alerts' "instant" window): the row expires then, and a retry whose
 *  first planned attempt falls at or after it is not queued at all.
 *  `opts.audienceContext` is what the fan-out needs to re-resolve WHO the notice was for when the cron releases the stored body (the per-call audience
 *  override and the per-event ids: AdminAudienceContext / SupervisorAudienceContext). A row without it is dropped by the cron (it cannot tell).
 *  Resolves false ONLY when the insert itself failed (the caller may keep its own marker unset so the send is attempted again); true when the
 *  email was queued or deliberately not queued. */
export async function enqueueEmailRetry(args: SendEmailArgs, result: SendEmailResult, opts: { expiresAt?: Date; audienceContext?: unknown } = {}): Promise<boolean> {
  return (await enqueueEmailRetryOutcome(args, result, opts)) !== 'failed'
}

/** What `enqueueEmailRetry` did, for a caller that must tell a stored row from a deliberate skip: 'queued' (a row was inserted), 'skipped' (nothing
 *  to queue: accepted, suppressed, unlabelled, attachments, channel off, no retry planned or past the deadline), 'failed' (the insert itself failed). */
export async function enqueueEmailRetryOutcome(args: SendEmailArgs, result: SendEmailResult, opts: { expiresAt?: Date; audienceContext?: unknown } = {}): Promise<'queued' | 'skipped' | 'failed'> {
  try {
    if (result.ok || result.suppressed) return 'skipped'
    const source = args.log?.source
    const kind = args.log?.kind
    if (!source || !kind) return 'skipped'
    if (args.attachments && args.attachments.length > 0) return 'skipped'
    if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true' || !process.env.RESEND_API_KEY) return 'skipped'
    const plan = planEmailRetry(result.error, 0, new Date())
    if (!plan.retry) return 'skipped'
    if (opts.expiresAt && plan.at.getTime() >= opts.expiresAt.getTime()) return 'skipped'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (createAdminClient() as any).from('email_retry_queue').insert({
      to_email: args.to,
      subject: args.subject,
      html: args.html,
      from_email: args.from ?? null,
      reply_to: args.replyTo ?? null,
      idempotency_key: args.idempotencyKey ?? null,
      source,
      kind,
      resource_type: args.log?.resourceType ?? null,
      resource_id: args.log?.resourceId ?? null,
      audience_context: opts.audienceContext ?? null,
      last_error: result.error.slice(0, 300),
      next_attempt_at: plan.at.toISOString(),
      ...(opts.expiresAt ? { expires_at: opts.expiresAt.toISOString() } : {}),
    })
    if (error) { console.error('[email-retry] enqueue failed', { kind, error }); return 'failed' }
    return 'queued'
  } catch (e) {
    console.error('[email-retry] enqueue failed', { kind: args.log?.kind, error: e })
    return 'failed'
  }
}
