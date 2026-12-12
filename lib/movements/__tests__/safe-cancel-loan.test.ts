import { describe, expect, it } from 'vitest'

import { safeCancelLoanId, safeCancelPair, type OpenLoan } from '../safe-cancel-loan'

// The pure twin of gm_cancel_loan_safely's rule (a)-(e) (supabase/tests/gm_cancel_loan_safely.test.sql): the page uses it only to SHOW the
// button, the database stays the authority. One table of cases, named like the pgTAP arms. Chain: Home -> A (OLDER, on_duty at Home)
// then A -> B (NEWER, filed while borrowed: prior_status 'borrowed', prior store A). X = the loan cancelled, Y = the other.

const HOME = 'det-home'
const A = 'det-a'
const B = 'det-b'

const loan = (over: Partial<OpenLoan> & { id: string }): OpenLoan => ({
  guardId: 'g1', appliedToStatus: true, priorStatus: 'on_duty', priorDetachmentId: HOME, borrowedToDetachmentId: A, ...over,
})
const OLDER = loan({ id: 'm-1' })
const NEWER = loan({ id: 'm-2', priorStatus: 'borrowed', priorDetachmentId: A, borrowedToDetachmentId: B })
const AT_B = { status: 'borrowed', detachmentId: B }

describe('safeCancelLoanId (the same cases as the pgTAP rule arms)', () => {
  it('the chained pair -> the NEWER loan id', () => {
    expect(safeCancelLoanId(AT_B, [OLDER, NEWER])).toBe('m-2')
  })

  it('reversed insertion order and reversed ids -> the same loan (no timestamps are read)', () => {
    expect(safeCancelLoanId(AT_B, [NEWER, OLDER])).toBe('m-2')
    const olderHigh = { ...OLDER, id: 'm-9' }
    const newerLow = { ...NEWER, id: 'm-0' }
    expect(safeCancelLoanId(AT_B, [olderHigh, newerLow])).toBe('m-0')
    expect(safeCancelLoanId(AT_B, [newerLow, olderHigh])).toBe('m-0')
  })

  it('the OLDER loan is never the answer', () => {
    expect(safeCancelLoanId(AT_B, [OLDER, NEWER])).not.toBe('m-1')
    expect(safeCancelPair(AT_B, [OLDER, NEWER])?.y.id).toBe('m-1')
  })

  it('(a) three open loans (cancelling the tail or the middle one) -> null', () => {
    const third = loan({ id: 'm-3', priorStatus: 'borrowed', priorDetachmentId: B, borrowedToDetachmentId: 'det-c' })
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: 'det-c' }, [OLDER, NEWER, third])).toBeNull()
  })

  it('(a) only one open loan -> null; no loans -> null', () => {
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: A }, [OLDER])).toBeNull()
    expect(safeCancelLoanId(AT_B, [])).toBeNull()
  })

  it('(a) two rows of the same loan id (a paging overlap) are one loan -> null', () => {
    expect(safeCancelLoanId(AT_B, [NEWER, NEWER])).toBeNull()
  })

  it('(a) loans of another guard are ignored by the caller; a mixed list is not safe', () => {
    expect(safeCancelLoanId(AT_B, [OLDER, NEWER, { ...OLDER, id: 'm-5', guardId: 'g2' }])).toBeNull()
  })

  it('(b) the cancelled loan has prior_status on_duty -> null', () => {
    expect(safeCancelLoanId(AT_B, [OLDER, { ...NEWER, priorStatus: 'on_duty' }])).toBeNull()
  })

  it('(b) the cancelled loan was never applied -> null', () => {
    expect(safeCancelLoanId(AT_B, [OLDER, { ...NEWER, appliedToStatus: false }])).toBeNull()
    expect(safeCancelLoanId(AT_B, [OLDER, { ...NEWER, appliedToStatus: null }])).toBeNull()
  })

  it('(c) the guard is on leave -> null', () => {
    expect(safeCancelLoanId({ status: 'on_leave', detachmentId: B }, [OLDER, NEWER])).toBeNull()
  })

  it('(c) the guard was moved by an order (borrowed at another store) -> null', () => {
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: 'det-z' }, [OLDER, NEWER])).toBeNull()
  })

  it('(c) the guard has no store -> null', () => {
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: null }, [OLDER, NEWER])).toBeNull()
  })

  it('(c) a loan with no borrowed_to falls back to its prior store as the destination (COALESCE)', () => {
    const newerNoDest = { ...NEWER, borrowedToDetachmentId: null, priorDetachmentId: A }
    // destination = prior = A, but then (d) needs Y to end at A too, and the guard must be at A.
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: A }, [OLDER, newerNoDest])).toBe('m-2')
  })

  it('(d) the older loan ends somewhere else than the newer one began -> null', () => {
    expect(safeCancelLoanId(AT_B, [{ ...OLDER, borrowedToDetachmentId: 'det-z' }, NEWER])).toBeNull()
  })

  it('(e) the older loan has prior_status borrowed (not restorable once alone) -> null', () => {
    expect(safeCancelLoanId(AT_B, [{ ...OLDER, priorStatus: 'borrowed' }, NEWER])).toBeNull()
  })

  it('(e) the older loan has no recorded prior status -> null', () => {
    expect(safeCancelLoanId(AT_B, [{ ...OLDER, priorStatus: null }, NEWER])).toBeNull()
  })

  it('both loans satisfying the rule cannot happen (b) and (e) are asymmetric: corrupt snapshots give null', () => {
    const x = loan({ id: 'm-1', priorStatus: 'borrowed', priorDetachmentId: A, borrowedToDetachmentId: B })
    const y = loan({ id: 'm-2', priorStatus: 'borrowed', priorDetachmentId: B, borrowedToDetachmentId: A })
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: B }, [x, y])).toBeNull()
    expect(safeCancelLoanId({ status: 'borrowed', detachmentId: A }, [x, y])).toBeNull()
  })
})

describe('safeCancelPair', () => {
  it('names the loan to cancel (x) and the loan that stays (y), so the page can word the confirm', () => {
    const pair = safeCancelPair(AT_B, [NEWER, OLDER])
    expect(pair?.x.id).toBe('m-2')
    expect(pair?.y.id).toBe('m-1')
  })
})
