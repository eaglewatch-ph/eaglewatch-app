// lib/awol/returned-queue-server.ts
// Tiny server readers shared by the batch-reminder cron + the batch-behind
// anomaly rule (Task 18) so neither hand-rolls its own count query. Both
// consumers already hold an admin/service-role client — pass it in.
import { needsFollowUp, type QueueNotice } from './returned-queue'

/** Count of active queued re-mails whose case is still open (riders-only weeks
 *  must still fire the reminder). Riders are few → filter open-ness in JS. */
export async function countQueuedRiders(sb: any): Promise<number> {
  const { data, error } = await sb
    .from('awol_notice_remails')
    .select('id, awol_notices(awol_cases(closed_at))')
    .is('remailed_at', null)
  if (error) throw error
  return ((data as any[]) ?? []).filter(
    (r) => r.awol_notices?.awol_cases && !r.awol_notices.awol_cases.closed_at,
  ).length
}

/** Count of open confirmed cases whose latest sent notice is an unresolved
 *  return (the returned-letters follow-up queue size). Mirrors the
 *  awol-letters-returned anomaly query. */
export async function countReturnedQueue(sb: any): Promise<number> {
  const { data, error } = await sb
    .from('awol_cases')
    .select('id, awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_resolution)')
    .is('closed_at', null)
    .not('confirmed_at', 'is', null)
  if (error) throw error
  let count = 0
  for (const c of (data as any[]) ?? []) {
    const q: QueueNotice[] = (c.awol_notices ?? []).map((x: any) => ({
      id: x.id, sequence: x.sequence, dateSent: x.date_sent, deliveryStatus: x.delivery_status,
      returnedResolution: x.returned_resolution ?? null, returnedAt: x.returned_at ?? null,
    }))
    if (needsFollowUp(q, null)) count++
  }
  return count
}
