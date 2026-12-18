// lib/notifications/email.ts
//
// Generic transactional email sender used by the notifications fan-out
// and the website-leads proposal emailer.
// Modelled on lib/email.ts (Resend via fetch, same RESEND_API_KEY /
// RESEND_FROM_EMAIL env vars) so we don't add a second SDK dependency.
//
// Two-stage gating: notifications email only sends when both
//   - EMAIL_NOTIFICATIONS_ENABLED === 'true' (feature flag)
//   - RESEND_API_KEY is set (existing infra)
//
// Either missing → no-op return so caller code stays simple. server-only
// import protects accidental client bundling of API keys.
//
// Attachment support: pass `attachments` as an array of { filename, content }
// where `content` is a base64-encoded string (Resend's raw API format).

import 'server-only'
import { fetchResendWithRetry } from './resend-limiter'
import { isEmailGloballyPaused } from './email-pause'
import { logEmailSend, type EmailLogContext } from './email-log'
import { getNotificationMeta, getRegisteredSeverity } from './registry'
import { e2eEmailSinkActive } from './e2e-email-sink'
import { isStaging } from '@/lib/staging/flag'
import { claimEmailThrottle, releaseEmailThrottle, throttleClaimKey } from './email-throttle'
import { emailDailyLimit, getEmailsSentToday, holdTierFor, noteEmailsAccepted, pendingEmailSlots, reserveEmailSlot } from './email-daily-usage'
import type { NotificationSource } from './registry-types'

export type SendEmailArgs = {
  to: string
  subject: string
  html: string
  /** Resend attachments: `content` is the file as a base64 string. */
  attachments?: { filename: string; content: string }[]
  /** Sender override (default RESEND_FROM_EMAIL ?? noreply@eaglewatch.app). The weekly digest passes the sender frozen at its
   *  first claim so a retry sends the identical request even if the env value changed in between. */
  from?: string
  /** Resend Idempotency-Key: the same key within 24 h is delivered once (copies lib/email.ts). Set it only when the payload
   *  is stable across retries; a repeat with a different payload is rejected by Resend. */
  idempotencyKey?: string
  // Optional reply-to address(es). The email sends from RESEND_FROM_EMAIL
  // (a no-reply); set this so replies route to a monitored inbox.
  replyTo?: string | string[]
  /** Diagnostic sends (test-copy) set this to bypass the master pause flag. */
  ignorePause?: boolean
  /** Optional labeling for the Email Activity Log (source/kind/resource).
   *  Absent → the row still logs with null labels. */
  log?: EmailLogContext
  /** Per-kind email throttle enforcement (spec PR4 §4.1). When present, sendEmail
   *  looks up the registry row; if email_throttle_seconds is set, the send must
   *  win the CAS claim or it is suppressed (logged reason='throttled'). Explicit
   *  arg — deliberately NOT piggybacked on the optional `log` labels, so a caller
   *  omitting log can't silently bypass enforcement. */
  throttle?: { source: NotificationSource; kind: string }
  /** Local epoch ms the whole send must end by (a cron route's limit minus a margin). No provider call starts at or after it and a
   *  retry wait that would cross it is not slept: the send ends as an ordinary unsuccessful one (the caller's retry path takes it).
   *  Omit for the default bounds (a wait above 10 s is not slept; each provider call aborts after 20 s). */
  notAfter?: number
}

export type SendEmailResult =
  | { ok: true }
  | { ok: false; error: string; suppressed?: 'throttled' | 'fanout_cap' | 'paused' | 'no_email_key' | 'daily_reserve' | 'email_disabled' }

/** True when sendEmail could deliver right now: the feature flag is on, the
 *  provider key is set, and email is not globally paused. Callers that count
 *  delivery ATTEMPTS check this first, so an outage of the whole channel is not
 *  charged to individual recipients (AI grammar budget alerts, 2d). */
export async function emailDeliveryAvailable(): Promise<boolean> {
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true') return false
  if (!process.env.RESEND_API_KEY) return false
  return !(await isEmailGloballyPaused())
}

const NOT_HELD = { held: false as const, release: () => {} }

/** Whether this send should be dropped to keep the rest of today's Resend quota for important email (email-daily-usage.ts).
 *  Held only when the send names a kind with a REAL registry row of severity low/medium AND today's count has reached that
 *  tier. Everything else (no kind, an unseeded kind such as a customer proposal, high/critical, a diagnostic send) is never held,
 *  and so pays no usage query. An unreadable count fails open.
 *  A send that is let through also RESERVES its place (counted with the other in-flight sends in the hold check) and returns the
 *  `release` that gives it back when the send ends. The check and the reserve run in one synchronous step after the awaited
 *  read, so a Promise.all burst cannot all pass on the same pre-burst count. */
async function admitUnderDailyReserve(args: SendEmailArgs): Promise<{ held: true } | { held: false; release: () => void }> {
  if (args.ignorePause) return NOT_HELD
  const ref = args.throttle ?? (args.log?.source && args.log.kind ? { source: args.log.source, kind: args.log.kind } : null)
  if (!ref) return NOT_HELD
  const severity = await getRegisteredSeverity(ref.source, ref.kind)
  if (severity !== 'low' && severity !== 'medium') return NOT_HELD
  const count = await getEmailsSentToday(new Date())
  if (count === null) return NOT_HELD
  if (holdTierFor(count + pendingEmailSlots(), emailDailyLimit()).includes(severity)) return { held: true }
  return { held: false, release: reserveEmailSlot() }
}

export async function sendEmail(args: SendEmailArgs): Promise<SendEmailResult> {
  // CI e2e only (two locks — see e2e-email-sink.ts): report success, send nothing.
  if (e2eEmailSinkActive()) {
    console.log('[email sink] e2e', { source: args.log?.source, kind: args.log?.kind })
    return { ok: true }
  }
  // Staging: a test copy of live data must never message anyone. Report success (the staging env has the flag off and no key, so
  // the normal path would read as a failure) and send nothing. Before the flag/key checks, like the e2e sink above.
  if (isStaging()) {
    console.log('[email sink] staging', { source: args.log?.source, kind: args.log?.kind })
    return { ok: true }
  }
  const enabled = process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true'
  const apiKey = process.env.RESEND_API_KEY

  // Outside production only, ahead of the flag check so a default dev box (flag and key both unset) gets it too: a box with no key can
  // never send, so `suppressed` makes the outbox stamp / skip the row instead of retrying it every run (#2158). In production a lost key
  // stays a plain failure (below), so live email retries rather than being dropped.
  if (!apiKey && process.env.NODE_ENV !== 'production') {
    console.log('[email stub] RESEND_API_KEY missing', { source: args.log?.source, kind: args.log?.kind })
    return { ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)', suppressed: 'no_email_key' }
  }
  if (!enabled) {
    if (process.env.NODE_ENV !== 'production') {
      console.log('[email stub] disabled (EMAIL_NOTIFICATIONS_ENABLED!=true)', { source: args.log?.source, kind: args.log?.kind })
    }
    // `suppressed`: a switched-off channel is a DELIBERATE skip (owner ruling 2026-12-18), like pause / throttle / daily reserve. Read as a plain
    // failure it made every cursor-advancing cron throw on its delivery assertion each run, and the backlog went out when the flag was turned on.
    // Only the flag is covered here: a lost RESEND_API_KEY in production (below) stays a plain failure so it is noticed.
    return { ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' }
  }
  if (!apiKey) return { ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)' }

  if (!args.ignorePause && (await isEmailGloballyPaused())) {
    if (process.env.NODE_ENV !== 'production') {
      console.log('[email stub] paused (master switch)', { source: args.log?.source, kind: args.log?.kind })
    }
    await logEmailSend({ ...args.log, to: args.to, subject: args.subject, status: 'suppressed', reason: 'paused' })
    // `suppressed` marks this a DELIBERATE drop: the outbox stamps paused rows
    // instead of retrying them, so a pause day can't accumulate a re-enable
    // flood (same doctrine as disabled digests — silence must not backlog).
    return { ok: false, error: 'Email paused (master switch)', suppressed: 'paused' }
  }

  // The throttle is claimed FIRST: a send the recipient throttle refuses never reaches the daily-reserve admission, so it cannot
  // hold the last in-flight slot and cause an eligible send to be dropped for nothing (#3110).
  const throttle = await claimThrottle(args)
  if (throttle.suppressed) return throttle.suppressed
  const claimedThrottleKey = throttle.key

  // A send held by the daily reserve gives the claim back, so a held send does not burn the recipient's throttle slot.
  const admission = await admitUnderDailyReserve(args)
  if (admission.held) {
    if (claimedThrottleKey) await releaseEmailThrottle(claimedThrottleKey)
    if (process.env.NODE_ENV !== 'production') {
      console.log('[email stub] held (daily reserve)', { source: args.log?.source, kind: args.log?.kind })
    }
    await logEmailSend({ ...args.log, to: args.to, subject: args.subject, status: 'suppressed', reason: 'daily_reserve' })
    // A deliberate drop like 'throttled': the outbox stamps it, the in-app copy was already delivered.
    return { ok: false, error: 'Email held: daily limit reserved for important email', suppressed: 'daily_reserve' }
  }

  // The reserved place is given back whichever way the send ends; an accepted send has already moved the count (noteEmailsAccepted).
  try {
    return await deliverEmail(args, apiKey, claimedThrottleKey)
  } finally {
    admission.release()
  }
}

/** The per-recipient throttle claim. `key` is set ONLY when claimEmailThrottle actually granted a slot (returned true), so the
 *  later unsuccessful paths know to release it. Fail-open (RPC error) also returns true and is tracked: the claim row may not
 *  exist then, and deleting a nonexistent row is a harmless no-op (see releaseEmailThrottle). */
async function claimThrottle(args: SendEmailArgs): Promise<{ suppressed: SendEmailResult; key: null } | { suppressed: null; key: string | null }> {
  if (!args.throttle) return { suppressed: null, key: null }
  const meta = await getNotificationMeta(args.throttle.source, args.throttle.kind)
  const interval = meta.email_throttle_seconds
  if (typeof interval !== 'number' || interval <= 0) return { suppressed: null, key: null }
  const key = throttleClaimKey(args.throttle.source, args.throttle.kind, args.to)
  const claimed = await claimEmailThrottle(key, interval)
  if (!claimed) {
    if (process.env.NODE_ENV !== 'production') {
      console.log('[email stub] throttled', { source: args.throttle.source, kind: args.throttle.kind })
    }
    await logEmailSend({ ...args.log, to: args.to, subject: args.subject, status: 'suppressed', reason: 'throttled' })
    return { suppressed: { ok: false, error: `Email throttled (min ${interval}s per recipient)`, suppressed: 'throttled' }, key: null }
  }
  return { suppressed: null, key }
}

/** The provider call, after every gate has passed and the throttle slot (if any) is held. */
async function deliverEmail(args: SendEmailArgs, apiKey: string, claimedThrottleKey: string | null): Promise<SendEmailResult> {
  try {
    // Paced + 429-retried: bursts (Promise.all fan-outs, the ~106-email
    // digest) drain at a safe rate instead of tripping Resend's rate limit.
    const response = await fetchResendWithRetry('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(args.idempotencyKey ? { 'Idempotency-Key': args.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: args.from ?? process.env.RESEND_FROM_EMAIL ?? 'noreply@eaglewatch.app',
        to: args.to,
        subject: args.subject,
        html: args.html,
        ...(args.attachments && args.attachments.length > 0
          ? { attachments: args.attachments }
          : {}),
        ...(args.replyTo && (!Array.isArray(args.replyTo) || args.replyTo.length > 0)
          ? { reply_to: args.replyTo }
          : {}),
      }),
    }, args.notAfter === undefined ? undefined : { notAfter: args.notAfter })
    if (!response.ok) {
      const body = await response.text()
      // The body can echo the address, so only the status is logged; the email log row below keeps its error text.
      console.error('[notifications/email] Resend API error', { status: response.status })
      const error = `Resend ${response.status}: ${body.slice(0, 200)}`
      // Release the throttle claim: a failed send must not permanently burn
      // the recipient's slot (see email-throttle.ts header for the failure
      // mode this closes).
      if (claimedThrottleKey) await releaseEmailThrottle(claimedThrottleKey)
      await logEmailSend({ ...args.log, to: args.to, subject: args.subject, status: 'failed', error })
      return { ok: false, error }
    }
    let providerMessageId: string | undefined
    try { providerMessageId = (await response.json())?.id } catch { /* non-JSON or unexpected content-type from Resend */ }
    await logEmailSend({ ...args.log, to: args.to, subject: args.subject, status: 'sent', providerMessageId })
    noteEmailsAccepted(1, new Date())
    return { ok: true }
  } catch (e) {
    const msg = (e as Error).message
    console.error('[notifications/email] fetch failed', { error: e })
    // Same release as the !response.ok path — the fetch itself threw (e.g.
    // network error) before we ever learned whether Resend accepted the send.
    if (claimedThrottleKey) await releaseEmailThrottle(claimedThrottleKey)
    await logEmailSend({ ...args.log, to: args.to, subject: args.subject, status: 'failed', error: msg })
    return { ok: false, error: msg }
  }
}
