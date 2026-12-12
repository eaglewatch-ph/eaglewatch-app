// lib/awol/returned-queue.ts
// Pure predicates for the AWOL returned-letters follow-up queue (PR8).
// Shared by the Active tab, both anomaly rules, the Addresses bounced tier,
// the profile chip, and the past-batches stat — one source of truth (the
// decideBatchReminder precedent) so surfaces can never drift.
import { daysSince } from '@/lib/awol/detect-pure'

export type ResolutionState = 'remail_queued' | 'remailed' | 'acknowledged'

export type QueueNotice = {
  id: string
  sequence: number
  dateSent: string | null
  deliveryStatus: string | null
  returnedResolution: ResolutionState | null
  returnedAt: string | null
}

/** Highest sequence with a date_sent — the PR3 latestDeliveryStatus semantics. */
export function latestSentNotice<T extends { sequence: number; dateSent: string | null }>(
  notices: T[],
): T | null {
  let best: T | null = null
  for (const n of notices) {
    if (!n.dateSent) continue
    if (!best || n.sequence > best.sequence) best = n
  }
  return best
}

/** The queue predicate (spec §3a): the case's LATEST SENT notice, returned,
 *  unresolved, on an open case. Older returned letters superseded by a newer
 *  sent letter are moot and never queue. */
export function needsFollowUp(
  notices: QueueNotice[],
  caseClosedAt: string | null,
): QueueNotice | null {
  if (caseClosedAt) return null
  const latest = latestSentNotice(notices)
  if (!latest) return null
  if (latest.deliveryStatus !== 'returned') return null
  if (latest.returnedResolution !== null) return null
  return latest
}

export function returnedAgingDays(returnedAt: string | null, today: string): number | null {
  if (!returnedAt) return null
  return Math.max(0, daysSince(String(returnedAt).slice(0, 10), today))
}

export type AgingTone = 'grey' | 'amber' | 'red'

export function agingTone(
  days: number | null,
  t: { amberDays: number; redDays: number },
): AgingTone {
  if (days == null) return 'grey'
  if (days >= t.redDays) return 'red'
  if (days >= t.amberDays) return 'amber'
  return 'grey'
}

/** Latest sent notice still 'mailed' with no delivery outcome after staleDays —
 *  the RR-card-encoding-discipline nudge (spec §10). */
export function awaitingOutcome(
  notices: QueueNotice[],
  today: string,
  staleDays: number,
): QueueNotice | null {
  const latest = latestSentNotice(notices)
  if (!latest || !latest.dateSent) return null
  if (latest.deliveryStatus !== 'mailed') return null
  return daysSince(String(latest.dateSent).slice(0, 10), today) >= staleDays ? latest : null
}

/** Every completed re-mail cycle implies a prior bounce; a current 'returned'
 *  status is one more. Used for the "bounced 2×" badge. */
export function bounceCount(remailedCycles: number, currentlyReturned: boolean): number {
  return remailedCycles + (currentlyReturned ? 1 : 0)
}

/** The bounce-hint payload for AddressEditDialog / profile chip: set when the
 *  row's letter is unresolved-returned OR written-off (acknowledged) on an open
 *  case — finding a better address is exactly the re-queue moment. */
export function bounceHint(ri: {
  needsFollowUp: boolean; resolution: string | null; noticeId: string | null;
  returnedAt: string | null; returnedReason: string | null
}): { noticeId: string; returnedAt: string | null; reason: string | null } | null {
  if ((ri.needsFollowUp || ri.resolution === 'acknowledged') && ri.noticeId) {
    return { noticeId: ri.noticeId, returnedAt: ri.returnedAt, reason: ri.returnedReason }
  }
  return null
}

/** A re-mail desync (precise signature): a sidecar re-mail COMPLETED
 *  (remailed_at set) so the letter is physically back in the mail, NO active
 *  (remailed_at IS NULL) sidecar row is in flight, yet the notice was never
 *  flipped — it still reads delivery_status='returned' AND
 *  returned_resolution='remail_queued'. This is exactly the state approve's
 *  rider stamping loop leaves when its notice `flipNotice()` double-fails
 *  (the sidecar stamp succeeded so the rider counted as re-mailed).
 *
 *  Deliberately EXCLUDES the two legitimate look-alikes:
 *   - Bounced-again: after a successful re-mail the letter bounces once more,
 *     so setNoticeDelivery('returned') reset returned_resolution to null — a
 *     genuine queue candidate, not a desync (resolution is null, not queued).
 *   - Second cycle in progress: a completed row plus an active (un-mailed)
 *     row means a fresh re-mail is already queued — repairing would clobber it
 *     (anyActive short-circuits to false).
 *
 *  When true, a later UI task WILL surface a Repair on the Active tab (not yet
 *  wired). */
export function remailDesync(
  notice: { deliveryStatus: string | null; returnedResolution: ResolutionState | null },
  remailRows: { remailedAt: string | null }[],
): boolean {
  const anyCompleted = remailRows.some((r) => r.remailedAt != null)
  const anyActive = remailRows.some((r) => r.remailedAt == null)
  if (!anyCompleted || anyActive) return false
  return notice.deliveryStatus === 'returned' && notice.returnedResolution === 'remail_queued'
}
