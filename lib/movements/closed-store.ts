// Closed-store guard, TypeScript half (#1778; SQL: supabase/migrations/20261111210000_gm_closed_store_conflict.sql).
//
// SQL decides: gm_closed_store_conflict() refuses a write that would NEWLY put a working guard on a terminated store, under the
// guard's row lock. This module only (a) words the refusal, (b) reads the reply objects ({detachment_id, detachment_name, end_date}),
// and (c) holds a TWIN of the predicate for the cases where TS must ask before calling the RPC (the supervisor "ask an admin"
// pre-check, previews). The twin is pinned to the SQL by lib/movements/__tests__/fixtures/closed-store-cases.json, which the vitest
// parity test, the pgTAP truth table and the sql-arms check all read. No I/O and no logging here: the guard's name only ever
// travels in a returned message, never in a log line (h14).

import { EMPLOYEE_ASSIGNABLE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { formatDatePHT } from '@/lib/datetime/pht'

/** The store a refusal names, as the SQL reply carries it (`detachment_id`, `detachment_name`, `end_date`). Every field may be null. */
export type ClosedStoreInfo = {
  detachmentId: string | null
  detachmentName: string | null
  /** YYYY-MM-DD, the day the store closed; null for a legacy undated termination. */
  endDate: string | null
}

/** What a failed action hands the UI when the closed-store guard refused: open `StoreClosedRevertDialog` when `canConfirm`, else show
 *  `error` as a long toast. `kind: 'revert'` puts the guard back on a store (an admin may restore them without one); `kind: 'apply'`
 *  files onto a closed store (a mistake; never confirmable). */
export type StoreClosedInfo = ClosedStoreInfo & {
  kind: 'revert' | 'apply'
  canConfirm: boolean
  /** The guard's name for the dialog; null when it could not be read. */
  guardName: string | null
  /** A revert only, when known: the status the undo would restore (the movement's prior status). "Reassign to an open store" files an Assignment Order,
   *  which sets On Duty, so it is not offered for a status that cannot take one (R1-F3; see canOfferReassign). Absent = unknown, the choice is offered and
   *  the server decides. */
  restoredStatus?: string
}

const ASSIGNABLE = new Set<string>(EMPLOYEE_ASSIGNABLE_STATUSES)

/** Whether the closed-store prompt may offer "Reassign to an open store": not when the undo restores a status an Assignment Order cannot take
 *  (suspended, a leave, under investigation ...). Same set bulk apply uses. The server refuses it too (reassignAfterUnassign). */
export function canOfferReassign(info: Pick<StoreClosedInfo, 'restoredStatus'>): boolean {
  return !info.restoredStatus || ASSIGNABLE.has(info.restoredStatus)
}

/** Reads the three keys of a `{"reason":"store_closed", ...}` reply, tolerating nulls and junk. */
export function parseClosedStoreReply(reply: unknown): ClosedStoreInfo {
  const r = (reply !== null && typeof reply === 'object' ? reply : {}) as Record<string, unknown>
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
  return { detachmentId: str(r.detachment_id), detachmentName: str(r.detachment_name), endDate: str(r.end_date) }
}

function closedPhrase(endDate: string | null): string {
  return endDate ? `which closed on ${formatDatePHT(endDate)}` : 'which is closed'
}

/** The user-facing refusal (plan Design 12). `guardName` is read by the action layer only on this path. */
export function closedStoreMessage(input: ClosedStoreInfo & { kind: 'revert' | 'apply'; canConfirm: boolean; guardName: string | null }): string {
  if (input.kind === 'apply') {
    const store = input.detachmentName ?? 'That store'
    return `${store}, ${closedPhrase(input.endDate)}, can't take this guard. Pick an open store or cancel this movement.`
  }
  const store = input.detachmentName ?? 'that store'
  const guard = input.guardName ?? 'The guard'
  const head = `${guard} would go back to ${store}, ${closedPhrase(input.endDate)}.`
  return input.canConfirm
    ? `${head} Reopen the store first, or confirm to put the guard back without a store.`
    : `${head} Ask an admin to restore it.`
}

/** Bulk runs never carry the confirm: a revert refused by the closed-store guard is SKIPPED with this text and left for the row menu.
 *  An apply refusal keeps its own text (nothing to decide: pick an open store). */
export function closedStoreBulkSkipMessage(input: StoreClosedInfo): string {
  if (input.kind === 'apply') return closedStoreMessage(input)
  const head = closedStoreMessage({ ...input, canConfirm: false }).replace(/ Ask an admin to restore it\.$/, '')
  return `${head} This one needs your decision: use its row menu to undo it on its own, then choose to restore the guard without a store.`
}

/** Shown (as a warning toast) after a guard was put back without a store, by the admin's confirm or because an exit undo leaves none. */
export function restoredWithoutStoreFollowUp(guardName: string | null): string {
  return `${guardName ?? 'The guard'} was restored without a store — reassign them.`
}

/**
 * TS twin of public.gm_closed_store_conflict (without the lock and without the state read). With cur_* the guard's current row and
 * new_* what the write would leave, a conflict is: NOT permanent-out(new status) AND the new store is terminated AND (the store
 * changes OR the guard's current status is permanent-out, a legacy row being revived). A NULL new status counts as not-inactive; a
 * NULL / unknown store never conflicts. `newStoreTerminated`: true = terminated, false = any other state, null = no such store or not
 * visible.
 */
export function wouldPutGuardOnClosedStore(input: {
  curStatus: string | null
  curDetachmentId: string | null
  newStatus: string | null
  newDetachmentId: string | null
  newStoreTerminated: boolean | null
}): boolean {
  if (input.newDetachmentId === null || isPermanentOutStatus(input.newStatus)) return false
  if (!(input.newDetachmentId !== input.curDetachmentId || isPermanentOutStatus(input.curStatus))) return false
  return input.newStoreTerminated === true
}
