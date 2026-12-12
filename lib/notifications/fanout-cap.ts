// Per-kind email fan-out cap (spec PR4 §4.3). sendEmail sees one recipient at
// a time and can never see the blast — so the cap lives HERE, called by the
// dispatcher email loops that hold the full recipient list. All-or-nothing:
// audience order carries no priority, so "first N" would be arbitrary and
// unexplainable. The cap is a guardrail against pathological audience
// resolutions, NOT the frequency dial (that's the throttle).
import 'server-only'
import { logEmailSend } from './email-log'
import type { NotificationSource } from './registry-types'

/** Pure decision: is this blast over the kind's cap? */
export function fanoutCapExceeded(cap: number | null | undefined, recipientCount: number): boolean {
  return typeof cap === 'number' && cap > 0 && recipientCount > cap
}

/** ONE summary log row for a suppressed blast — a 200-recipient blast must not
 *  write 200 email_send_log rows. */
export async function logCappedBlast(
  source: NotificationSource, kind: string, recipientCount: number, subject?: string,
): Promise<void> {
  await logEmailSend({
    to: `(blast of ${recipientCount} suppressed)`,
    subject, source, kind, status: 'suppressed', reason: 'fanout_cap',
  })
}
