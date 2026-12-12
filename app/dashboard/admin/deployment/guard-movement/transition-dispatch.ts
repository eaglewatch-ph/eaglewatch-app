// app/dashboard/admin/deployment/guard-movement/transition-dispatch.ts
//
// The Guard Movement queue's (from, to) → server-action dispatch, extracted
// from GuardMovementClient so the mapping is unit-testable (the keyboard 'a'
// shortcut, the inline status pill, and the shell dialog all flow through
// this one function). Closes only over module-level action imports — safe to
// call from any client context.

import { toast } from 'sonner'
import {
  acknowledgeMovement,
  flagMovement,
  cancelMovement,
  resubmitMovement,
  approveBackToDutyMovement,
  confirmBorrowedMovement,
  withdrawMovement,
} from './actions'
import { announceConfirmedRestore, announceFollowUp, type RecordOnlyAnswer, type RestoreResult } from '@/components/movements/StoreClosedRevertDialog'
import { GM_PARKED_NEEDS_REVIEW } from '@/lib/movements/bulk-runner'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import type { StoreClosedInfo } from '@/lib/movements/closed-store'
import type { GuardMovedOnInfo } from '@/lib/movements/status-transitions'
import type { LicenceBlocked } from '@/lib/movements/licence-gate'
import type { TransitionResult } from '@/components/admin/queue-page/types'
import type { GuardMovementRow } from './guard-movement-config'
import { movementPrimaryTarget, type MovementStatus as CanonicalStatus } from '@/lib/movements/transitions-data'

/**
 * Keyboard 'a' / primary row action target, row-aware. Thin row-shaped
 * adapter over the canonical movementPrimaryTarget in transitions-data.ts
 * (colocated with the type carve-out tables + consistency-tested there).
 */
export function movementPrimaryActionTarget(
  row: Pick<GuardMovementRow, 'movement_type' | 'review_status'>,
): string {
  return movementPrimaryTarget(row.movement_type, row.review_status as CanonicalStatus)
}

/** A failed action result as the shell sees it: the ready sentence plus, when the closed-store guard refused, the info the caller prompts on. */
function failed(r: { error: string; storeClosed?: StoreClosedInfo; licenceBlocked?: LicenceBlocked; guardMovedOn?: GuardMovedOnInfo }): TransitionResult {
  return {
    ok: false,
    error: r.error,
    ...(r.storeClosed ? { storeClosed: r.storeClosed } : {}),
    ...(r.licenceBlocked ? { licenceBlocked: r.licenceBlocked } : {}),
    ...(r.guardMovedOn ? { guardMovedOn: r.guardMovedOn } : {}),
  }
}

/** Success toasts every adapter shares: the funnel's `followUp` warning (+ the success toast after a confirmed restore, whose wording
 *  follows what the server reports, not the fact that the confirm was sent). The queue's quiet refusal showed nothing, so a confirmed
 *  retry that did not leave the guard store-less still owes the admin a plain success line. */
function announce(r: RestoreResult, confirmClosedStore?: true): void {
  if (confirmClosedStore) announceConfirmedRestore(r, 'Movement updated.')
  else announceFollowUp(r.followUp, r.restoredWithoutStore)
}

/** `confirmClosedStore` is sent ONLY on the retry an admin confirmed in StoreClosedRevertDialog; `cancelRecordOnly` ONLY on the retry an admin confirmed in
 *  GuardMovedOnDialog (#1752; the server's answer from the stop, bound to what the dialog showed). A record-only success is announced by its own followUp sentence. */
export async function dispatchMovementTransition(
  rowId: string,
  from: string,
  to: string,
  reason?: string,
  confirmClosedStore?: true,
  /** A Deployment editor's licence override reason, sent ONLY on the retry they typed it in (the database decides whether it counts). */
  licenceOverrideReason?: string,
  cancelRecordOnly?: RecordOnlyAnswer,
): Promise<TransitionResult> {
  if (to === 'acknowledged') {
    const r = await acknowledgeMovement({ id: rowId, fromStatus: from as MovementStatus, licenceOverrideReason })
    if (r.ok && r.flaggedAsDuplicate) toast.warning(GM_PARKED_NEEDS_REVIEW) // parked behind an older twin: nothing was applied
    return r.ok ? { ok: true } : failed(r)
  }
  if (to === 'flagged') {
    const r = await flagMovement({ id: rowId, reason: reason ?? '', fromStatus: from as MovementStatus, licenceOverrideReason })
    if (r.ok && r.flaggedAsDuplicate) toast.warning(GM_PARKED_NEEDS_REVIEW)
    return r.ok ? { ok: true } : failed(r)
  }
  if (to === 'cancelled') {
    const r = await cancelMovement({
      id: rowId,
      fromStatus: from as MovementStatus,
      reason,
      confirmClosedStore,
      licenceOverrideReason,
      ...(cancelRecordOnly ? { cancelRecordOnly } : {}),
    })
    if (!r.ok) return failed(r)
    announce(r, confirmClosedStore)
    // Cancelling an acknowledged row tries to revert employees.status to
    // the prior snapshot. If the row was acknowledged before the snapshot
    // column existed (legacy data), the revert is skipped — surface that
    // explicitly so admins know to fix the guard's status manually.
    // A record-only / already-there result (leftAsIs) is terminal: the guard was deliberately not moved, so the legacy-row warning would be false.
    if (from === 'acknowledged' && !r.leftAsIs && !r.revertedToPriorState) {
      toast.warning('Movement cancelled, but the guard\'s prior status was not on file (legacy row). Set the guard\'s status manually if needed.', { duration: 8000 })
    }
    return { ok: true }
  }
  // Approve an RBTD's return (pending|flagged → approved_back_to_duty). The
  // funnel snapshots the parent leave into prior_status and keeps the guard
  // out; filing the Assignment Order later advances it to back_to_duty.
  // `reason` (collected by the dialog for discipline cases) is the written
  // note the funnel requires when rbtd_is_discipline_case is true.
  if (to === 'approved_back_to_duty') {
    const r = await approveBackToDutyMovement({
      id: rowId,
      fromStatus: from as MovementStatus,
      note: reason ?? null,
    })
    return r.ok ? { ok: true } : { ok: false, error: r.error }
  }
  // Confirm a supervisor-filed On Duty – Borrowed loan (pending → borrowed).
  // The keyboard 'a' shortcut resolves this target via
  // movementPrimaryActionTarget; the inline pill offers it on pending
  // on_duty_borrowed rows.
  if (to === 'borrowed') {
    const r = await confirmBorrowedMovement({ id: rowId, fromStatus: from as MovementStatus, licenceOverrideReason })
    if (r.ok && r.flaggedAsDuplicate) toast.warning(GM_PARKED_NEEDS_REVIEW)
    return r.ok ? { ok: true } : failed(r)
  }
  // Withdraw a not-yet-applied movement on the filer's behalf (pending /
  // flagged / needs_review → withdrawn). withdrawMovement reads the row's
  // current status itself and gates filer-vs-admin; the reason is mandatory
  // for the audit trail — the UI collects it via FlagWithReasonDialog
  // ('withdrawn' is in MOVEMENT_TRANSITIONS_REQUIRING_REASON).
  if (to === 'withdrawn') {
    if (!reason?.trim()) {
      return { ok: false, error: 'Withdrawal reason is required.' }
    }
    const r = await withdrawMovement({ id: rowId, reason: reason.trim(), confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) })
    if (!r.ok) return failed(r)
    announce(r, confirmClosedStore)
    return { ok: true }
  }
  // flagged → pending (re-queue a flagged row), acknowledged → pending (undo
  // my acknowledgment), approved_back_to_duty → pending (undo an RBTD
  // approval before the AO), AND needs_review → pending (send a parked
  // duplicate back to the queue) all go through resubmitMovement. The funnel
  // reads `fromStatus` to decide which side-effects to reverse.
  if (to === 'pending' && (from === 'flagged' || from === 'acknowledged' || from === 'approved_back_to_duty' || from === 'needs_review')) {
    const r = await resubmitMovement({ id: rowId, fromStatus: from as MovementStatus, reason, confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) })
    if (!r.ok) return failed(r)
    announce(r, confirmClosedStore)
    // Surface the same legacy-row warning we show for cancel-from-ack:
    // if the row was acknowledged before the snapshot column existed,
    // the employees-side revert is skipped.
    if (from === 'acknowledged' && !r.leftAsIs && !r.revertedToPriorState) {
      toast.warning('Moved back to pending, but the guard\'s prior status was not on file (legacy row). Set the guard\'s status manually if needed.', { duration: 8000 })
    }
    return { ok: true }
  }
  return { ok: false, error: `Unsupported transition ${from} → ${to}` }
}
