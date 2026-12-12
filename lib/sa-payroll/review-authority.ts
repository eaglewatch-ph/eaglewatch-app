// Pure pieces of the SA payroll decision rule (owner decision 2026-09-30): only
// an admin with reports-admin edit access decides a DMC, and never their own.
// Since 20260930170000 no signed-in session can change a DMC, so these server
// checks ARE the enforcement — the review actions write with the service role
// only after passing them.

/** Passed to requireAdminSectionEdit(key, label) → "Only admins can review SA payroll." */
export const ADMIN_ONLY_REVIEW_LABEL = 'review SA payroll.'

export const OWN_DMC_ERROR = "You can't review your own payroll — another admin has to."

/** `ownEmployeeIds` comes from loadOwnEmployeeIds (every record the user IS). */
export function isOwnDmc(ownEmployeeIds: Set<string>, dmcSaId: string | null | undefined): boolean {
  return !!dmcSaId && ownEmployeeIds.has(dmcSaId)
}

export const STALE_DMC_ERROR = 'Changed before it could be decided — reload.'
/** An approve whose day ticks changed (or whose DMC moved) between the day check and the write: nothing was approved. */
export const APPROVE_RACE_ERROR = 'Payroll changed while you were approving — reload and check again'
export const UNSUBMITTED_DMC_ERROR = 'The SA has not submitted this DMC yet — nudge them instead of deciding it.'

/** The queue view's `queue_status` (20260818100000): pending + never submitted is a draft. */
export function dmcQueueStatus(row: { review_status: string; submitted_at: string | null }): string {
  return row.review_status === 'pending' && !row.submitted_at ? 'draft' : row.review_status
}

/** Compare-and-set filters: the UPDATE only lands if the row is STILL in the
 *  state the caller read. Chain `.select('id')` after and treat 0 rows as stale. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function casOnReadState(query: any, row: { review_status: string; submitted_at: string | null }) {
  const q = query.eq('review_status', row.review_status)
  return row.submitted_at ? q.not('submitted_at', 'is', null) : q.is('submitted_at', null)
}

export function partitionOwnDmcIds(
  ids: string[],
  ownDmcIds: Set<string>,
): { allowed: string[]; skipped: { id: string; reason: string }[] } {
  return {
    allowed: ids.filter((id) => !ownDmcIds.has(id)),
    skipped: ids.filter((id) => ownDmcIds.has(id)).map((id) => ({ id, reason: OWN_DMC_ERROR })),
  }
}
