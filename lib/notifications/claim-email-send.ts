// lib/notifications/claim-email-send.ts
// The claim a notification email sweep takes on a row right before it calls sendEmail (process-notification-emails, seven-day-deliver). Two overlapping runs can read the same due row;
// without a claim both would send it (a row at 4 attempts could reach the provider a 5th and 6th time). The claim is one conditional UPDATE that parks the row for CLAIM_LEASE_MS
// (`email_retry_at` = now + lease): it matches only while the row is unsent, still at the attempt count this run read and still due, so exactly one of two runs wins and the other sends nothing.
// No schema change: the lease is the same `email_retry_at` column the retry schedule uses, and it ends one of three ways:
//  - the send succeeds or is deliberately dropped: the caller stamps `email_sent_at` (the lease no longer matters);
//  - the send fails: recordEmailFailure overwrites the lease with the backoff time (its compare-and-set on `email_attempts` still holds, the claim never changes the count);
//  - the send neither stamps nor charges an attempt (a missing key): releaseEmailClaim puts the row back, and a run that died mid-send never releases, so the row is due again once the lease is over.
// Never throws.
import { CLAIM_LEASE_MS, emailRetryDueFilter } from './email-retry-policy'

export type EmailClaim = { status: 'claimed'; lease: string } | { status: 'lost' } | { status: 'error' }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function claimEmailSend(sb: any, n: { id: string; email_attempts?: number | null }, now: Date = new Date()): Promise<EmailClaim> {
  const lease = new Date(now.getTime() + CLAIM_LEASE_MS).toISOString()
  const { data, error } = await sb.from('notifications').update({ email_retry_at: lease }).eq('id', n.id).is('email_sent_at', null).eq('email_attempts', n.email_attempts ?? 0).or(emailRetryDueFilter(now)).select('id')
  if (error) {
    console.error('[notification-email] claiming a row before its send errored', { notificationId: n.id })
    return { status: 'error' }
  }
  // zero rows: another run holds the row (or delivered it, or recorded an attempt on it) since this run read it
  return ((data ?? []) as unknown[]).length === 0 ? { status: 'lost' } : { status: 'claimed', lease }
}

/** Gives a claimed row back untouched (no attempt charged, due at once) — only while it still carries this claim's lease. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function releaseEmailClaim(sb: any, n: { id: string; email_attempts?: number | null }, lease: string): Promise<void> {
  const { error } = await sb.from('notifications').update({ email_retry_at: null }).eq('id', n.id).is('email_sent_at', null).eq('email_attempts', n.email_attempts ?? 0).eq('email_retry_at', lease)
  // an unsuccessful release only delays the row until the lease is over
  if (error) console.error('[notification-email] releasing a claim errored', { notificationId: n.id })
}
