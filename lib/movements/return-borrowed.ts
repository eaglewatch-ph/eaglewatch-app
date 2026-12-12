// The client side of gm_return_borrowed (PR 4b B): "Return now" on the Borrowed Guards page is ONE rpc call = ONE transaction (lock the
// guard, then its open loans; restore the guard when the loan is provably its only open loan and the guard still shows the loan's
// state; stamp returned_at / returned_by). This module has no I/O of its own beyond the one call in `returnBorrowedViaRpc`; it also
// holds the fixed texts, because a 'use server' file may export only async functions.
//
// Reply shapes (the migration's):
//   {"status":"returned","guard_id":<uuid>,"restored_detachment_id":<uuid>|null[,"store_closed_unassigned":<uuid>]}   the guard is back on duty
//        (store_closed_unassigned: the admin confirmed "restore without a store" and the home store has since closed; #1778 3a)
//   {"status":"conflict","reason":"store_closed","detachment_id","detachment_name","end_date"}   the home store has closed; nothing written
//   {"status":"stamped","guard_id":<uuid>}                  the loan was closed but the guard was NOT moved (O24: the UI says so)
//   {"status":"already_returned","guard_id":<uuid>}         an earlier press (or the nightly job) already returned it; nothing written
//   {"status":"not_borrowed"}                               not an active borrowed loan
//   {"status":"other_open_loan","open_loans":<int>}         the guard has two or more open loans; nothing written
// and its errors (42501, 22023, P0002, 55P03, ...), every one of which rolled the call back.
//
// This is the ONE reader of that reply (the earlier `mapRestoreReply(…, 'returned')` branch in restore-reply.ts was folded in here;
// restore-reply.ts now reads only gm_restore_guard_after_request_revert / gm_revert_request_bound).
//
// Error mapping is file-movement.ts's `classifyRpcError` (precedence in its header): a rolled-back code -> busy text, a proven
// rejection -> fixed text, anything else (status 0, 5xx without a rolled-back code, a throw, a body that is none of the five statuses)
// -> `unknown`, the only outcome that MAY have committed. The database's own text never reaches a user (h34).

import { parseClosedStoreReply, type ClosedStoreInfo } from '@/lib/movements/closed-store'
import { isLicenceBlockError, LICENCE_UNDO_REFUSED_MESSAGE, parseLicenceConflict, type LicenceBlockInfo } from '@/lib/movements/licence-gate'
import { classifyRpcError, RELIEF_OTHER_LOAN_MESSAGE, type RpcError } from '@/lib/movements/file-movement'
import { STATUS_LABELS } from '@/lib/employees'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/commit-messages'

export { RELIEF_OTHER_LOAN_MESSAGE }

/** Owner D1 wording. "Press Return again" is safe: a loan that did return answers `already_returned` and nothing is written twice. */
export const RETURN_OUTCOME_UNKNOWN_MESSAGE = "Couldn't confirm the return. Refresh: if the loan is still listed, press Return again."
/** Owner D2 wording, for exactly two open loans. */
export const RETURN_TWO_LOANS_MESSAGE = 'This guard has two active loans. Cancel the wrong one, then return the other.'
/** The loan was closed without moving the guard (O24); shown on the row. */
export const STAMPED_NOTICE = 'Loan closed. The guard was not moved: check their placement.'
/** Today's text (guard-movement/actions.ts). */
export const NOT_ACTIVE_LOAN_MESSAGE = 'Not an active borrowed loan.'

/** The "Return now" confirm, when the page KNOWS the guard's current status and it is not `borrowed` (e.g. on leave): gm_return_borrowed
 *  would answer `stamped` (the loan closes, the guard is not moved), so the dialog must not promise a restore. Null/empty status
 *  (unknown) -> null: the caller keeps today's restore text. The database stays the authority; this only sets the expectation. */
export function returnNotMovedCopy(guardName: string, guardStatus: string | null | undefined): string | null {
  if (!guardStatus || guardStatus === 'borrowed') return null
  const label = (STATUS_LABELS as Record<string, string>)[guardStatus] ?? guardStatus.replace(/_/g, ' ')
  return `${guardName} is no longer on this loan (now ${label}). This closes the loan; the guard will not be moved.`
}

/** O4: 2 -> the owner sentence; n >= 3 -> the counted sentence; anything else (missing, NaN, fractional, < 2) -> the owner sentence. */
export function returnManyLoansMessage(openLoans: number): string {
  if (typeof openLoans === 'number' && Number.isInteger(openLoans) && openLoans >= 3) {
    return `This guard has ${openLoans} active loans. Cancel the wrong ones, then return the last one.`
  }
  return RETURN_TWO_LOANS_MESSAGE
}

/** `code` is the constant the caller may log (h14): the database error code, or the reply status that refused. */
export type ReturnBorrowedOutcome =
  | {
      kind: 'ok'
      how: 'returned' | 'stamped'
      restoredDetachmentId: string | null
      /** The guard the call locked (the reply's own; null from a reply that predates PR 4b). */
      guardId: string | null
      /** The closed store the guard was taken off when the admin's confirm was honored; null otherwise. */
      storeClosedUnassigned: string | null
    }
  | { kind: 'ok'; how: 'already_returned' }
  /** The guard's home store has closed and nothing was written: the caller asks an admin, then retries with the flag. */
  | ({ kind: 'store_closed' } & ClosedStoreInfo)
  /** The person's security licence is expired / missing and the return cannot be proven (`licence_unprovable`); nothing was written. A Deployment
   *  editor (`info.canOverride`) may retry with a reason. `info` is null for a raised EWL01 (the safety net: fixed sentence, no box). */
  | { kind: 'licence'; info: LicenceBlockInfo | null; message: typeof LICENCE_UNDO_REFUSED_MESSAGE }
  | { kind: 'refused'; message: string; code: string }
  | { kind: 'unknown'; message: typeof RETURN_OUTCOME_UNKNOWN_MESSAGE; code: string | null }

const unknownOutcome = (code: string | null = null): ReturnBorrowedOutcome => ({ kind: 'unknown', message: RETURN_OUTCOME_UNKNOWN_MESSAGE, code })
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/** Reads the reply of gm_return_borrowed (see the header). */
export function mapReturnBorrowedResult(reply: {
  data: unknown
  error: RpcError | null | undefined
  status: number | null | undefined
}): ReturnBorrowedOutcome {
  if (reply.error) {
    const c = classifyRpcError({ error: reply.error, status: reply.status })
    if (c.kind === 'busy') return { kind: 'refused', message: GUARD_RECORD_BUSY_MESSAGE, code: c.code }
    if (c.kind === 'rejected') {
      if (isLicenceBlockError(reply.error)) return { kind: 'licence', info: null, message: LICENCE_UNDO_REFUSED_MESSAGE }
      return { kind: 'refused', message: c.code === 'P0002' ? GUARD_RECORD_NOT_UPDATED_MESSAGE : COMMIT_REFUSED_MESSAGE, code: c.code }
    }
    return unknownOutcome(c.code)
  }
  // No error, but a transport-level status of 0 is not a reply to trust, whatever its body says.
  if (reply.status === 0) return unknownOutcome()

  const d = reply.data
  if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
    const r = d as Record<string, unknown>
    switch (r.status) {
      case 'returned': {
        const det = r.restored_detachment_id
        const done = { kind: 'ok', how: 'returned', guardId: str(r.guard_id), storeClosedUnassigned: str(r.store_closed_unassigned) } as const
        if (det === null || det === undefined) return { ...done, restoredDetachmentId: null }
        if (typeof det === 'string' && det.length > 0) return { ...done, restoredDetachmentId: det }
        return unknownOutcome()
      }
      case 'stamped':
        return { kind: 'ok', how: 'stamped', restoredDetachmentId: null, guardId: str(r.guard_id), storeClosedUnassigned: null }
      case 'already_returned':
        return { kind: 'ok', how: 'already_returned' }
      case 'not_borrowed':
        return { kind: 'refused', message: NOT_ACTIVE_LOAN_MESSAGE, code: 'not_borrowed' }
      case 'other_open_loan':
        return { kind: 'refused', message: returnManyLoansMessage(r.open_loans as number), code: 'other_open_loan' }
      case 'conflict':
        // Only the closed-store conflict is a reply of this RPC; any other conflict is not trusted.
        if (r.reason === 'store_closed') return { kind: 'store_closed', ...parseClosedStoreReply(r) }
        if (r.reason === 'licence_unprovable') {
          const lic = parseLicenceConflict(r)
          if (lic) return { kind: 'licence', info: lic.info, message: LICENCE_UNDO_REFUSED_MESSAGE }
        }
    }
  }
  return unknownOutcome()
}

/** The slice of a Supabase client the helper needs (callers cast their typed client at the call site). */
export type ReturnRpcClient = {
  rpc: (
    fn: string,
    args: { p_movement_id: string; p_unassign_if_store_closed?: boolean; p_licence_override_reason?: string },
  ) => PromiseLike<{ data: unknown; error: RpcError | null; status?: number | null } | null | undefined>
}

/** Returns a loan with ONE rpc call to gm_return_borrowed and maps the reply. Never throws and NEVER retries: a throw or a rejected
 *  promise is `unknown`, because the request may have reached the database (pressing Return again is safe: `already_returned`).
 *  `opts.unassignIfStoreClosed` is the admin's confirm (true ONLY on the retry they confirmed); without `opts` the database default
 *  (off) applies. */
export async function returnBorrowedViaRpc(
  supabase: ReturnRpcClient,
  movementId: string,
  opts?: { unassignIfStoreClosed?: boolean; licenceOverrideReason?: string },
): Promise<ReturnBorrowedOutcome> {
  try {
    const reply = await supabase.rpc(
      'gm_return_borrowed',
      opts
        ? {
            p_movement_id: movementId,
            p_unassign_if_store_closed: opts.unassignIfStoreClosed === true,
            ...(opts.licenceOverrideReason ? { p_licence_override_reason: opts.licenceOverrideReason } : {}),
          }
        : { p_movement_id: movementId },
    )
    if (!reply) return unknownOutcome()
    return mapReturnBorrowedResult({ data: reply.data, error: reply.error, status: reply.status })
  } catch {
    return unknownOutcome()
  }
}
