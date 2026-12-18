// lib/notifications/record-email-failure.ts
// Records one hard send failure of a notification email on its row (attempt count + next try, see email-retry-policy.ts) and logs the give-up once.
// Never throws: a failed bookkeeping write only means the row is read again next run, as before the retry schedule existed.
import { logEmailSend } from './email-log'
import { nextEmailAttempt } from './email-retry-policy'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function recordEmailFailure(sb: any, n: { id: string; recipient_id: string; kind: string; email_attempts?: number | null }, now: Date = new Date()): Promise<{ gaveUp: boolean }> {
  const next = nextEmailAttempt(n.email_attempts ?? 0, now)
  const { error } = await sb.from('notifications').update({ email_attempts: next.attempts, email_retry_at: next.retryAt }).eq('id', n.id)
  if (error) {
    console.error('[notification-email] recording a failed send errored', { notificationId: n.id })
    return { gaveUp: false }
  }
  if (next.gaveUp) {
    await logEmailSend({ to: `(user ${n.recipient_id})`, source: 'personal', kind: n.kind, status: 'failed', error: `gave up after ${next.attempts} failed attempts`, resourceType: 'notification', resourceId: n.id })
  }
  return { gaveUp: next.gaveUp }
}
