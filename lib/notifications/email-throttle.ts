// Per-(kind, recipient-address) email throttle claim. Backed by the atomic
// try_claim_email_throttle CAS RPC (migration 20260723150000) — exact
// minimum-interval semantics, deliberately NOT consume_rate_limit (whose
// weighted sliding window starves at limit=1 and whose cleanup corrupts
// windows > 2h). Claim BEFORE the send, but RELEASED on send failure
// (releaseEmailThrottle below, called by lib/notifications/email.ts) so a
// transient provider error (Resend 500, fetch throw) doesn't permanently
// consume the slot — without the release, a claim-then-fail run would hit
// the DENIED claim on retry, get suppressed as 'throttled', and the outbox
// stamps it as delivered: the email is dropped forever without ever
// actually sending. Small accepted race: a concurrent send for the same key
// between claim and release could itself get suppressed — acceptable (the
// in-app row always exists, and the alternative — no release at all — is
// strictly worse).
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import * as Sentry from '@sentry/nextjs'
import type { NotificationSource } from './registry-types'

/** Bucket key: address-keyed so it works uniformly for profile recipients
 *  and external_emails audience members. Address is normalized (trim +
 *  lowercase) so case variation across audience sources can't split buckets. */
export function throttleClaimKey(source: NotificationSource, kind: string, toEmail: string): string {
  return `throttle:${source}:${kind}:${toEmail.trim().toLowerCase()}`
}

/** True = send allowed (claim stamped). False = inside the min interval.
 *  FAIL OPEN: any RPC error returns true — for flood control a silently lost
 *  alert is worse than one extra email. */
export async function claimEmailThrottle(key: string, minIntervalSeconds: number): Promise<boolean> {
  try {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).rpc('try_claim_email_throttle', {
      p_key: key, p_min_interval_seconds: minIntervalSeconds,
    })
    if (error) {
      // A persistently broken throttle silently becomes the flood this feature
      // prevents — surface fail-open like checkRateLimit does.
      Sentry.captureException(new Error(error.message), {
        tags: { component: 'email-throttle', failure_mode: 'fail_open' },
        level: 'warning',
      })
      console.error('[email-throttle] rpc failed — failing open', { error })
      return true
    }
    return data === true
  } catch (e) {
    Sentry.captureException(e, {
      tags: { component: 'email-throttle', failure_mode: 'fail_open' },
      level: 'warning',
    })
    console.error('[email-throttle] failed open', { error: e })
    return true
  }
}

/** Release a previously-granted throttle claim (delete the claim row) so a
 *  send that failed AFTER claiming doesn't permanently burn the recipient's
 *  slot. Never throws — swallows + logs, mirroring claimEmailThrottle's
 *  fail-open posture (a broken release must not become a second failure
 *  mode on top of the original send failure). Deleting a claim row that
 *  doesn't exist (e.g. the claim RPC failed open and never inserted one) is
 *  a harmless no-op. */
export async function releaseEmailThrottle(key: string): Promise<void> {
  try {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('email_throttle_claims').delete().eq('claim_key', key)
    if (error) console.error('[email-throttle] release failed', { error })
  } catch (e) {
    console.error('[email-throttle] release failed', { error: e })
  }
}
