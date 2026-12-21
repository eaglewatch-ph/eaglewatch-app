// lib/notifications/record-email-failure.ts
// Records one hard send failure of a notification email on its row (attempt count + next try, see email-retry-policy.ts) and logs the give-up once.
// A sweep claims a row before sending it (claim-email-send.ts), so overlapping runs rarely both reach this write; it stays as the second line of defence and overwrites the claim's lease with the backoff time.
// The write is conditional on the row still being unsent at the attempt count this run read: of two runs only the one that changed the row counts the give-up, and a row
// the other run delivered meanwhile is not marked given up. The give-up trace is a 'suppressed' row (reason 'given_up'): the send itself is already one 'failed' row in the log
// (sendEmail), so a 'failed' trace would count the fifth failure twice.
// Never throws: an unsuccessful bookkeeping write only means the row is read again next run, as before the retry schedule existed.
import { logEmailSend } from './email-log'
import { nextEmailAttempt } from './email-retry-policy'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function recordEmailFailure(sb: any, n: { id: string; recipient_id: string; kind: string; email_attempts?: number | null }, now: Date = new Date()): Promise<{ gaveUp: boolean }> {
  const previous = n.email_attempts ?? 0
  const next = nextEmailAttempt(previous, now)
  const { data, error } = await sb.from('notifications').update({ email_attempts: next.attempts, email_retry_at: next.retryAt }).eq('id', n.id).eq('email_attempts', previous).is('email_sent_at', null).select('id')
  if (error) {
    console.error('[notification-email] recording a failed send errored', { notificationId: n.id })
    return { gaveUp: false }
  }
  // nothing changed: another run already recorded this attempt or delivered the row
  if (((data ?? []) as unknown[]).length === 0) return { gaveUp: false }
  if (next.gaveUp) {
    await logEmailSend({ to: `(user ${n.recipient_id})`, source: 'personal', kind: n.kind, status: 'suppressed', reason: 'given_up', error: `gave up after ${next.attempts} unsuccessful attempts`, resourceType: 'notification', resourceId: n.id })
  }
  return { gaveUp: next.gaveUp }
}
