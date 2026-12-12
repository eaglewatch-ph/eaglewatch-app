// lib/movements/transition-warnings.ts
//
// Pure helper — NO React, NO server deps. Shared warning copy for guard-
// movement status transitions, shown in FlagWithReasonDialog before the
// admin commits. One source of truth so the queue shell path
// (GuardMovementClient.getWarningBody), the ⋯ Actions menu
// (MovementRowActions), and the detail-page widget (MovementStatusActions)
// can never drift on what a transition actually does.

/** Warning body for a (from → to) review_status transition, or undefined
 *  when the transition needs no caveat. */
export function movementTransitionWarning(from: string, to: string): string | undefined {
  if (from === 'acknowledged' && to === 'cancelled') {
    return "This will undo the acknowledgment. The guard's status will revert to its prior value, and for assignment orders the detachment will also revert (if that store has since closed, you will be asked before the guard is put back without a store). The movement record stays but is no longer counted in the queue."
  }
  if (from === 'acknowledged' && to === 'pending') {
    return "This will undo your acknowledgment and put the row back in the queue for review. The guard's status reverts to its prior value (and for assignment orders, the detachment also reverts). Use this if you acknowledged by mistake."
  }
  if (from === 'acknowledged' && to === 'flagged') {
    return "Flagging keeps the guard's applied status unchanged — it only marks this row for attention (same effect as flagging from pending). To undo the acknowledgment instead, use Back to Pending."
  }
  if (from === 'approved_back_to_duty' && to === 'pending') {
    return 'This will undo the Back-to-Duty approval and return the request to the queue for review. The guard stays out (the approval had not changed their status — that happens when the Assignment Order is filed).'
  }
  if (from === 'deployed' && to === 'cancelled') {
    return "This will cancel the deployment. The guard's status reverts to its prior value and the detachment reverts to the previous posting (if that store has since closed, you will be asked before the guard is put back without a store). If this Assignment Order closed a Back-to-Duty request, that request reopens."
  }
  return undefined
}

/** Warning body shown when approving a discipline-case RBTD — the funnel
 *  rejects the approval without a written note (audit-trail requirement). */
export const RBTD_DISCIPLINE_NOTE_WARNING =
  'This Request Back to Duty is a discipline case — a written note is required for the audit trail (e.g. how the violation was settled).'
