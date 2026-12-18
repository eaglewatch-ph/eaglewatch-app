// timeline-fields.ts
//
// Which changed-field names the MovementTimeline (row-diff feed) renders.
// review_status is suppressed when the dedicated Status History strip has rows
// (the strip owns status changes) — but movements older than the transition
// audit table (born 2026-05-20) have NO strip rows, so for those the timeline
// keeps review_status visible rather than losing the history entirely.
// updated_at/edited_by/applied_seq/rev are bookkeeping noise, always suppressed (rev is the row version the held-movement clear compares: every write moves it, so it would show as 'rev updated' on each edit and on the notice worker's claim writes; applied_seq is the internal apply-order counter stamped on every acknowledge; the discipline_notice_* columns are the notice outbox's delivery stamp, claim and back-off).

const SUPPRESS_ALWAYS = new Set(['updated_at', 'edited_by', 'applied_seq', 'rev', 'discipline_notice_sent_at', 'discipline_notice_claim', 'discipline_notice_claimed_at', 'discipline_notice_attempts', 'discipline_notice_next_attempt_at'])

export function timelineVisibleFields(
  changedFields: string[] | null | undefined,
  opts: { includeReviewStatus?: boolean } = {},
): string[] {
  return (changedFields ?? []).filter((k) => {
    if (SUPPRESS_ALWAYS.has(k)) return false
    if (k === 'review_status') return opts.includeReviewStatus === true
    return true
  })
}
