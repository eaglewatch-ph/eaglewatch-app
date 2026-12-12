// lib/notifications/email-daily-usage.ts
//
// How many emails were sent today, against Resend's daily quota, and which severities to hold back when the day is filling up.
//
// Resend's quota counts every recipient (to + cc + bcc) per UTC day and rejects everything after it with a 429
// daily_quota_exceeded (the first real failures came after ~206-209 recipients). A burst of low-priority reminders could use the
// whole day before a critical alert needed it, so sendEmail (email.ts) drops low, then medium, registry kinds once the day is
// half, then three-quarters, used. High/critical kinds, incident emails (lib/email.ts), diagnostic sends and sends it cannot
// identify as a seeded registry kind are never held.
import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { Severity } from './registry-types'

/** The owner-set daily ceiling (2026-12-05): a little under Resend's observed cut-off. */
export const DEFAULT_EMAIL_DAILY_LIMIT = 200

/** Start of the current Resend quota day. Deliberately UTC midnight (8:00 AM PHT), NOT a PHT day: Resend resets its quota at
 *  00:00 UTC, so this is a documented exception to invariant #5 (PHT datetime). Never use it to bucket anything a person reads
 *  as "today" in Manila. */
export function providerDayStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

/** EMAIL_DAILY_LIMIT when it is a positive integer, else the default (blank, zero, negative, fractional, text). */
export function parseEmailDailyLimit(raw: string | undefined): number {
  const t = raw?.trim()
  if (!t || !/^\d+$/.test(t)) return DEFAULT_EMAIL_DAILY_LIMIT
  const n = Number(t)
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_EMAIL_DAILY_LIMIT
}

export function emailDailyLimit(): number {
  return parseEmailDailyLimit(process.env.EMAIL_DAILY_LIMIT)
}

/** Share of the limit at which each tier starts holding (low reminders first, then medium too). */
export const HOLD_LOW_FROM = 0.5
export const HOLD_MEDIUM_FROM = 0.75

/** Pure: the severities held when `count` recipients have already gone out today under `limit`. */
export function holdTierFor(count: number, limit: number): readonly Severity[] {
  if (count >= limit * HOLD_MEDIUM_FROM) return ['low', 'medium']
  if (count >= limit * HOLD_LOW_FROM) return ['low']
  return []
}

/** Pure: the counts at which the two tiers start (100 and 150 at the default limit), for the settings meter. */
export function holdPoints(limit: number): { low: number; medium: number } {
  return { low: Math.ceil(limit * HOLD_LOW_FROM), medium: Math.ceil(limit * HOLD_MEDIUM_FROM) }
}

/** Addresses in a logged to_email (incident emails log every To address in one row, joined by ", "). */
function toAddressCount(toEmail: string | null): number {
  return (toEmail ?? '').split(',').filter((a) => a.trim().length > 0).length
}

/** Recipients sent since `since`: one per status='sent' row, plus the cc/bcc of the rows that carry any and the To addresses beyond
 *  the first of an incident row (one row, several To addresses: lib/email.ts). THROWS on a failed read. Never selects more than one
 *  page of rows: the head count is a count, and only the few multi-recipient rows come back (paged by fetchAllRows). */
async function countRecipientsSince(since: Date): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const sinceIso = since.toISOString()
  const { count, error } = await admin
    .from('email_send_log')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'sent')
    .gte('created_at', sinceIso)
  if (error || typeof count !== 'number') throw new Error('email_send_log count read failed')
  const multi = await fetchAllRows<{ source: string | null; to_email: string | null; cc_count: number; bcc_count: number }>(
    () => admin
      .from('email_send_log')
      .select('source, to_email, cc_count, bcc_count')
      .eq('status', 'sent')
      .gte('created_at', sinceIso)
      .or('cc_count.gt.0,bcc_count.gt.0,source.eq.incident'),
  )
  return count + multi.reduce(
    (sum, r) => sum + (r.cc_count ?? 0) + (r.bcc_count ?? 0) + (r.source === 'incident' ? Math.max(0, toAddressCount(r.to_email) - 1) : 0),
    0,
  )
}

// ---- per-instance cache ------------------------------------------------------------------------------------------------
// One read per ~60 s per server instance instead of one per low/medium send, plus this instance's own accepted sends added
// locally so a fan-out inside one instance sees itself. Other instances' sends show up at the next refresh.
const CACHE_TTL_MS = 60_000
// A failed read is remembered briefly too, so a broken table is not hammered (and Sentry not flooded) by every send.
const FAILURE_TTL_MS = 15_000
let cache: { dayStart: number; at: number; count: number | null } | null = null
// The one read in progress per quota day: a burst on an expired cache shares it instead of each send starting its own.
let inflight: { dayStart: number; promise: Promise<number | null> } | null = null
// Sends this instance has admitted whose provider answer is not in yet. The count only moves once a send is accepted and logged, so
// without these a concurrent burst would all see the same pre-burst number and slip past the hold point together.
let pendingSlots = 0

/** Test seam: forget the cached count and any in-flight read or pending slot. */
export function resetEmailDailyUsageCache(): void { cache = null; inflight = null; pendingSlots = 0 }

/** Sends admitted but not yet accepted or failed (see above). Read it in the same synchronous step as the hold check. */
export function pendingEmailSlots(): number { return pendingSlots }

/** Reserve one admitted send's place in today's count. Call in the same synchronous step as the hold check; the returned function
 *  gives it back (once) when the send ends, accepted or not: an accepted send is then in the count via noteEmailsAccepted. */
export function reserveEmailSlot(): () => void {
  pendingSlots += 1
  let released = false
  return () => { if (!released) { released = true; pendingSlots = Math.max(0, pendingSlots - 1) } }
}

/** Recipients sent so far this UTC day, cached (see above). null = the count could not be read: callers FAIL OPEN and send, since
 *  a silently dropped alert is worse than one extra email (same posture as email-throttle.ts). */
export async function getEmailsSentToday(now: Date): Promise<number | null> {
  const dayStart = providerDayStartUtc(now).getTime()
  if (cache && cache.dayStart === dayStart && now.getTime() - cache.at < (cache.count === null ? FAILURE_TTL_MS : CACHE_TTL_MS)) {
    return cache.count
  }
  if (inflight && inflight.dayStart === dayStart) return inflight.promise
  const entry = { dayStart, promise: readAndCache(dayStart, now.getTime()) }
  inflight = entry
  void entry.promise.then(() => { if (inflight === entry) inflight = null })
  return entry.promise
}

/** Never rejects. A failed read keeps a still-valid count of the same day (retried after FAILURE_TTL_MS); only with nothing to
 *  keep does it cache null, so one bad read in a burst cannot switch the hold off for the whole instance. */
async function readAndCache(dayStart: number, nowMs: number): Promise<number | null> {
  try {
    const count = await countRecipientsSince(new Date(dayStart))
    cache = { dayStart, at: nowMs, count }
    return count
  } catch (e) {
    Sentry.captureException(e, { tags: { component: 'email-daily-usage', failure_mode: 'fail_open' }, level: 'warning' })
    console.error('[email-daily-usage] read failed, failing open', { error: e })
    const kept = cache && cache.dayStart === dayStart ? cache.count : null
    if (kept !== null) {
      cache = { dayStart, at: nowMs - (CACHE_TTL_MS - FAILURE_TTL_MS), count: kept }
      return kept
    }
    cache = { dayStart, at: nowMs, count: null }
    return null
  }
}

/** Add `recipients` (to + cc + bcc) the provider just accepted to this instance's cached count. No cache for today = nothing to add:
 *  the next read counts them from the log. */
export function noteEmailsAccepted(recipients: number, now: Date): void {
  if (cache && cache.count !== null && cache.dayStart === providerDayStartUtc(now).getTime()) cache.count += recipients
}

// ---- the settings page's meter -----------------------------------------------------------------------------------------

export type EmailDailyUsage = {
  /** Recipients sent this UTC day. */
  sent: number
  limit: number
  /** Sends dropped today by the daily reserve (reason daily_reserve). */
  held: number
  /** Sends Resend refused today for the daily quota. */
  quotaFailures: number
  /** Next quota reset (00:00 UTC), ISO. */
  resetsAtIso: string
}

/** Uncached read for the settings page. Returns null when any read fails, so the page shows "unavailable" rather than a wrong 0. */
export async function loadEmailDailyUsage(now: Date): Promise<EmailDailyUsage | null> {
  const dayStart = providerDayStartUtc(now)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const sinceIso = dayStart.toISOString()
  try {
    const [sent, held, quota] = await Promise.all([
      countRecipientsSince(dayStart),
      admin.from('email_send_log').select('id', { count: 'exact', head: true })
        .eq('status', 'suppressed').eq('reason', 'daily_reserve').gte('created_at', sinceIso),
      admin.from('email_send_log').select('id', { count: 'exact', head: true })
        .eq('status', 'failed').gte('created_at', sinceIso)
        .or('error.ilike.%daily_quota_exceeded%,error.ilike.%daily email sending quota%'),
    ])
    if (held.error || typeof held.count !== 'number' || quota.error || typeof quota.count !== 'number') {
      console.error('[email-daily-usage] meter read failed', { error: held.error ?? quota.error })
      return null
    }
    return {
      sent, limit: emailDailyLimit(), held: held.count, quotaFailures: quota.count,
      resetsAtIso: new Date(dayStart.getTime() + 86_400_000).toISOString(),
    }
  } catch (e) {
    console.error('[email-daily-usage] meter read failed', { error: e })
    return null
  }
}
