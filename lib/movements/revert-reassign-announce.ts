'use client'

// Client half of "Reassign to an open store" for the Guard Movement revert surfaces (3b-1 App-D3): runs revertMovementAndReassign and
// words ITS answer with the Guard Request toast (fixed copy, an optional link as the toast's action), then `onDone` (the caller's
// useSafeRefresh) when the revert committed. A rejected action is the prompt runner's to catch: runChoice (StoreClosedRevertDialog) shows
// its fixed retry text, leaves one breadcrumb and repaints once through its own surviving useSafeRefresh. Pass the prompt's `refresh`
// as `onDone`, not a row's own useSafeRefresh: a row of an optimistic queue is unmounted by then and would drop the repaint.

import { settleRevertReassign } from '@/lib/guard-requests/revert-reassign-announce'
import type { StoreClosedPromptApi } from '@/components/movements/StoreClosedRevertDialog'
import { revertMovementAndReassign } from './revert-reassign-actions'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import type { MovementRevertKind, RevertMovementReassignInput } from './revert-reassign-types'

export async function runMovementRevertReassign(input: RevertMovementReassignInput, onDone: () => void, intercept?: StoreClosedPromptApi['intercept']): Promise<void> {
  const r = await revertMovementAndReassign(input)
  settleRevertReassign(r, onDone, intercept, (licenceOverrideReason) => runMovementRevertReassign({ ...input, licenceOverrideReason }, onDone, intercept))
}

/** The revert step the queue's (from, to) transition means, or null when that transition is not a revert (acknowledge, flag, approve...). */
export function movementRevertKind(from: string, to: string): MovementRevertKind | null {
  if (to === 'cancelled') return 'cancel'
  if (to === 'withdrawn') return 'withdraw'
  if (to === 'pending' && (from === 'flagged' || from === 'acknowledged' || from === 'approved_back_to_duty' || from === 'needs_review')) return 'resubmit'
  return null
}

/** The "Reassign to an open store" choice for a queue transition, or undefined when that transition is not a revert (the prompt then
 *  offers no third button). `onDone` is the prompt's `refresh` (the owner's useSafeRefresh). */
export function movementReassigner(
  movementId: string,
  from: string,
  to: string,
  reason: string | null | undefined,
  onDone: () => void,
  /** The prompt's `intercept` (a licence refusal then asks for the reason) and the licence reason this surface already holds, if any. */
  licence?: { intercept: StoreClosedPromptApi['intercept']; reason?: string },
): ((detachmentId: string) => Promise<void>) | undefined {
  const kind = movementRevertKind(from, to)
  if (!kind) return undefined
  return (detachmentId) => runMovementRevertReassign(
    { movementId, kind, fromStatus: from as MovementStatus, reason: reason ?? null, detachmentId, ...(licence?.reason ? { licenceOverrideReason: licence.reason } : {}) },
    onDone,
    licence?.intercept,
  )
}
