// The safe-cancel rule of the two-loans notice (PR 4b, Task 12), as a pure function.
//
// A guard with two open loans cannot be returned with "Return now". The one-click "Cancel this loan" is offered only on the loan whose
// cancel is provably safe: the NEWER loan of a chain Home -> A (older), A -> B (newer, filed while borrowed: prior_status 'borrowed',
// prior store A). Cancelling it puts the guard exactly in the older loan's state, which then returns normally. Cancelling the OLDER
// one would send the guard Home while the newer loan still says B, so it is never offered.
//
// With X = the loan cancelled and Y = the other open loan, ALL must hold (no timestamps are read):
//   (a) the guard has EXACTLY two open loans, X and Y;
//   (b) X.applied_to_status is true and X.prior_status = 'borrowed';
//   (c) the guard shows X's state: status 'borrowed' and detachment = COALESCE(X.borrowed_to, X.prior_detachment);
//   (d) Y ends where X began: COALESCE(Y.borrowed_to, Y.prior_detachment) = X.prior_detachment;
//   (e) Y is restorable once alone: Y.prior_status is not null and not 'borrowed'.
// This only decides whether to SHOW the button. gm_cancel_loan_safely (migration 20261118120100) re-checks the same rule under the
// guard's locks in the cancel's own transaction and stays the authority; keep the two in step (supabase/tests/gm_cancel_loan_safely.test.sql).

export type OpenLoan = {
  id: string
  guardId: string
  appliedToStatus: boolean | null
  priorStatus: string | null
  priorDetachmentId: string | null
  borrowedToDetachmentId: string | null
}

export type GuardState = { status: string | null; detachmentId: string | null }

/** Where a loan sends the guard: the borrowing store, else (no borrowed_to) the store the loan was filed at. */
export function loanDestination(l: Pick<OpenLoan, 'borrowedToDetachmentId' | 'priorDetachmentId'>): string | null {
  return l.borrowedToDetachmentId ?? l.priorDetachmentId ?? null
}

/** The (loan to cancel, loan that stays) pair when the rule holds for exactly one of the two loans, else null. `openLoans` are the
 *  guard's open loans; a row listed twice (a paging overlap) counts once. */
export function safeCancelPair(guard: GuardState, openLoans: OpenLoan[]): { x: OpenLoan; y: OpenLoan } | null {
  const unique = new Map<string, OpenLoan>()
  for (const l of openLoans) if (!unique.has(l.id)) unique.set(l.id, l)
  const loans = [...unique.values()]
  if (loans.length !== 2) return null // (a)
  if (new Set(loans.map((l) => l.guardId)).size !== 1) return null // one guard's loans only
  const holds = (x: OpenLoan, y: OpenLoan): boolean =>
    x.appliedToStatus === true && x.priorStatus === 'borrowed' && // (b)
    guard.status === 'borrowed' && guard.detachmentId === loanDestination(x) && // (c)
    loanDestination(y) === x.priorDetachmentId && // (d)
    y.priorStatus !== null && y.priorStatus !== 'borrowed' // (e)
  const [first, second] = loans
  const firstOk = holds(first, second)
  const secondOk = holds(second, first)
  if (firstOk === secondOk) return null // neither, or (corrupt snapshots) both: no button
  return firstOk ? { x: first, y: second } : { x: second, y: first }
}

/** The id of the loan whose one-click cancel is provably safe, or null. */
export function safeCancelLoanId(guard: GuardState, openLoans: OpenLoan[]): string | null {
  return safeCancelPair(guard, openLoans)?.x.id ?? null
}
