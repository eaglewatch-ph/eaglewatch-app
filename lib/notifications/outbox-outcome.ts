// lib/notifications/outbox-outcome.ts
// Pure: how the email-outbox cron treats one SendEmailResult. Suppressed
// results (throttle, fan-out cap, daily reserve, master pause, email feature flag off) are DELIBERATE drops —
// stamping them prevents a permanent head-of-line retry loop (spec PR4 §4.2)
// and keeps a pause day from accumulating a re-enable flood; real failures
// retry.
import type { SendEmailResult } from './email'

export function outboxOutcome(r: SendEmailResult): { stamp: boolean; bucket: 'sent' | 'skipped' | 'failed' } {
  if (r.ok) return { stamp: true, bucket: 'sent' }
  if (r.suppressed) return { stamp: true, bucket: 'skipped' }
  return { stamp: false, bucket: 'failed' }
}

/** Pure: how a multi-recipient blast (one fire, N sendEmail results) resolves.
 *  'sent' when ANY send succeeded (stamp — don't re-mail the good recipient);
 *  'suppressed' when non-empty and EVERY result was a deliberate suppression
 *  (throttle/cap) — stamp, same no-retry-loop rationale as outboxOutcome;
 *  'failed' otherwise — including a mix of suppressed + hard failures and the
 *  empty blast (a real failure must keep its retry path). */
export function blastOutcome(results: SendEmailResult[]): 'sent' | 'suppressed' | 'failed' {
  if (results.some((r) => r.ok)) return 'sent'
  if (results.length > 0 && results.every((r) => !r.ok && r.suppressed)) return 'suppressed'
  return 'failed'
}
