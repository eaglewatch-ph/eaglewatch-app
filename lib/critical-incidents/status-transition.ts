// lib/critical-incidents/status-transition.ts
// Pure, client-safe. The ONE place that knows which columns each Critical
// Incident status change writes — shared by the single and bulk server actions
// so they cannot drift, and so P2-9 (resolved_by overwritten by the reviewer)
// cannot come back through one path.
import type { IncidentStatus, ReviewStatus } from '@/types/reports'

export const CI_STATUS_CONFLICT = 'Someone else just handled this — refresh.'
/** The review claim lost, and the re-read shows the row back in Resolved: the winner's send failed and rolled back. */
export const CI_REVIEW_CLAIM_LOST = 'Someone else just handled this — refresh and try again.'
/** How long after a review claim a resend is treated as racing that review's own send.
 *  Known limit: a review batch that runs longer than this (up to 50 sequential sends) lets its
 *  later rows age out of the window while still sending. */
export const CI_REVIEW_EMAIL_WINDOW_MS = 2 * 60 * 1000
export const CI_REVIEW_EMAIL_IN_FLIGHT = 'An email for this incident is still being sent — try again in a few minutes.'

/** The per-incident send claim (ci_claim_email_send, migration 20270118140000): at most ONE email send per incident at a time,
 *  across review (single + bulk) and every resend. A claim older than the lease can be taken over (a request that died mid-send).
 *  Must equal the interval in the migration; the unit test pins it against the largest server-action maxDuration. */
export const CI_EMAIL_SEND_LEASE_MINUTES = 10
export const CI_EMAIL_SEND_LEASE_MS = CI_EMAIL_SEND_LEASE_MINUTES * 60_000
/** The sender stops starting provider attempts this long before its lease ends, so it cannot still be sending when a takeover wins. */
export const CI_EMAIL_SEND_DEADLINE_MARGIN_MS = 2 * 60_000
/** Each provider fetch of a claimed send is aborted after this long (lib/email.ts). */
export const CI_EMAIL_SEND_FETCH_TIMEOUT_MS = 30_000
/** The outcome of a provider fetch that timed out or got a gateway answer (502/503): the request may already have reached the provider, so the email
 *  may or may not have been sent. Never a plain failure (no rollback, no invitation to send again straight away). */
export const CI_EMAIL_SEND_INDETERMINATE = 'The provider could not confirm the send, so it may or may not have been sent. Check delivery before sending it again.'

/** Local time after which a send that won its claim at `claimStartedMs` (read BEFORE the claim call, so earlier than the database stamp)
 *  must not start another provider attempt. */
export function ciEmailSendNotAfter(claimStartedMs: number): number {
  return claimStartedMs + CI_EMAIL_SEND_LEASE_MS - CI_EMAIL_SEND_DEADLINE_MARGIN_MS
}

/** The time limit of an action that sends incident emails: every page one can be sent from exports this as its `maxDuration`
 *  (a literal there, as Next requires; a unit test pins them to it). */
export const CI_EMAIL_ACTION_MAX_SECONDS = 300
/** The end of such an action is kept free of provider attempts: record the outcome, release the claim, answer. */
export const CI_EMAIL_ACTION_RESERVE_MS = 25_000
/** One row of a bulk send at its worst: files 20 s + provider 30 s + bookkeeping. */
export const CI_BULK_EMAIL_ROW_WORST_CASE_MS = 75_000

/** Local time after which no provider attempt of the action that started at `actionStartedMs` may still be running. */
export function ciEmailActionNotAfter(actionStartedMs: number): number {
  return actionStartedMs + CI_EMAIL_ACTION_MAX_SECONDS * 1000 - CI_EMAIL_ACTION_RESERVE_MS
}

/** Whether a bulk send may still claim its next row. */
export function hasTimeForBulkEmailRow(actionStartedMs: number, nowMs: number): boolean {
  return actionStartedMs + CI_EMAIL_ACTION_MAX_SECONDS * 1000 - nowMs >= CI_BULK_EMAIL_ROW_WORST_CASE_MS
}

/** What ci_claim_email_send answers. Only `won` carries a token. */
export type CiClaimOutcome = 'won' | 'in_flight' | 'changed' | 'gone' | 'denied'

/** A live claim on a row read earlier (advisory pre-filter only: the claim function decides). */
export function hasLiveEmailSendClaim(
  row: { email_send_claim?: string | null; email_send_claimed_at?: string | null },
  nowMs: number,
): boolean {
  if (!row.email_send_claim || !row.email_send_claimed_at) return false
  const claimedMs = Date.parse(row.email_send_claimed_at)
  return Number.isNaN(claimedMs) || nowMs - claimedMs < CI_EMAIL_SEND_LEASE_MS
}

/**
 * Is the review email for this row probably still being sent? The review claim (claimReview) flips
 * the row to `email_sent` BEFORE the send and `dispatchIncidentEmail` stamps `last_emailed_at`
 * AFTER it, so a recent `reviewed_at` with no later `last_emailed_at` is a send in flight. The claim
 * itself leaves no marker that outlives a failed rollback, so the window is what tells an in-flight
 * send from a stranded row (email_sent, never emailed), which a resend must still be able to fix.
 * A heuristic with no migration. Does not stop two resends racing each other: the send claim does that.
 * Kept UNCONDITIONALLY next to the claim, so a review still sending from the previous deploy (which took no claim) is never doubled.
 */
export function isReviewEmailInFlight(
  row: { status: string; reviewed_at: string | null; last_emailed_at?: string | null },
  nowMs: number,
): boolean {
  if (row.status !== 'email_sent' || !row.reviewed_at) return false
  const reviewedMs = Date.parse(row.reviewed_at)
  if (Number.isNaN(reviewedMs) || nowMs - reviewedMs > CI_REVIEW_EMAIL_WINDOW_MS) return false
  if (!row.last_emailed_at) return true
  const emailedMs = Date.parse(row.last_emailed_at)
  return Number.isNaN(emailedMs) || emailedMs < reviewedMs
}
/** The status re-read that explains a lost conditional write itself failed. */
export const CI_STATUS_RECHECK_FAILED = "Couldn't check this incident — refresh and try again."
export const CI_BULK_STATUS_CAP = 200
export const CI_BULK_EMAIL_CAP = 50
export const CI_BULK_READ_FAILED = 'Could not load the selected incidents — nothing was changed. Try again.'

export type CiStatusPatch = Partial<{
  status: IncidentStatus
  is_resolved: boolean
  resolved_at: string | null
  resolved_by: string | null
  resolution_notes: string | null
  review_status: ReviewStatus
  reviewer_id: string | null
  reviewed_at: string | null
  reviewer_notes: string | null
  /** The review generation (see ci_claim_email_send): a fresh uuid per successful review. */
  review_id: string
}>

export function buildCiStatusPatch(a: {
  from: IncidentStatus
  to: IncidentStatus
  actorId: string
  now: string
  resolvedAt: string | null
  resolutionNotes?: string | null
  reviewerNotes?: string | null
}): CiStatusPatch {
  const reviewer = a.reviewerNotes ? { reviewer_notes: a.reviewerNotes } : {}
  if (a.from === a.to) {
    return {
      ...(a.to === 'resolved' && a.resolutionNotes ? { resolution_notes: a.resolutionNotes } : {}),
      ...reviewer,
    }
  }
  if (a.from === 'unresolved' && a.to === 'resolved') {
    return {
      status: 'resolved', is_resolved: true, resolved_at: a.resolvedAt ?? a.now, resolved_by: a.actorId,
      ...(a.resolutionNotes ? { resolution_notes: a.resolutionNotes } : {}),
      ...reviewer,
    }
  }
  if (a.from === 'resolved' && a.to === 'unresolved') {
    return { status: 'unresolved', is_resolved: false, resolved_at: null, resolved_by: null, resolution_notes: null, ...reviewer }
  }
  if (a.from === 'resolved' && a.to === 'email_sent') {
    return { status: 'email_sent', review_status: 'reviewed', reviewer_id: a.actorId, reviewed_at: a.now, ...reviewer }
  }
  if (a.from === 'email_sent' && a.to === 'resolved') {
    return { status: 'resolved', review_status: 'pending', reviewer_id: null, reviewed_at: null, reviewer_notes: null }
  }
  throw new Error(`Invalid CI status transition ${a.from} → ${a.to}`)
}

export type CiReviewSnapshot = {
  review_status: ReviewStatus | null
  reviewer_id: string | null
  reviewed_at: string | null
}

/** A claimed review whose email did not go out goes back to the review queue
 *  with the review state it had before the claim (status, review_status,
 *  reviewer_id, reviewed_at). reviewer_notes is deliberately NOT in the patch
 *  (owner decision 2026-10-07): the notes the reviewer typed for this send were
 *  saved by the claim and stay saved, so pressing Send again needs no retyping.
 *  When nothing was typed the claim never wrote the column, so the earlier
 *  value is still there. */
export function buildCiReviewRollbackPatch(prior: CiReviewSnapshot): CiStatusPatch {
  return {
    status: 'resolved',
    review_status: prior.review_status ?? 'pending',
    reviewer_id: prior.reviewer_id,
    reviewed_at: prior.reviewed_at,
  }
}

/** Every selected id lands in exactly ONE bucket, so
 *  processed + skipped + failed + (skippedNoRecipients ?? 0) + (skippedInFlight ?? 0) + (rollbackFailed ?? 0) + (sendUnconfirmed ?? 0)
 *  + (notStarted?.length ?? 0) = unique ids.
 *  rollbackFailed is its OWN bucket, not a subset of failed: a review send that
 *  failed AND whose rollback did not apply, so the row may be stranded in
 *  email_sent with no email (failed counts only the sends that were cleanly
 *  rolled back). rollbackFailed is set by the review path only; skippedNoRecipients and
 *  skippedInFlight by review and resend. */
export type CiBulkCounts = {
  processed: number; skipped: number; failed: number
  skippedNoRecipients?: number
  /** Review and resend: rows whose email is still going out (a live send claim, or isReviewEmailInFlight for an older deploy), left alone. */
  skippedInFlight?: number
  rollbackFailed?: number
  /** Review and resend: sends whose provider request timed out (CI_EMAIL_SEND_INDETERMINATE): the email may have gone out, so the row is
   *  NOT rolled back and NOT in failedIds (a retry would risk a second email). */
  sendUnconfirmed?: number
  /** Review and resend: ids of the rows not reached before the action's time ran out. Nothing was written on them; they stay ticked. */
  notStarted?: string[]
  /** Ids of the rows counted in failed + rollbackFailed (never skipped rows): the list keeps
   *  exactly these ticked after a run so the admin can retry them. */
  failedIds?: string[]
}
export type CiBulkResult = ({ ok: true } & CiBulkCounts) | { error: string }

export function tooManySelected(count: number, cap: number, email: boolean): string {
  return `You selected ${count} incidents. ${email ? 'Email' : 'Change'} at most ${cap} in one batch — narrow the selection.`
}
