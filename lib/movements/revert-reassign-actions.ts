'use server'

// "Reassign to an open store" on every Guard Movement revert that shows the closed-store prompt (plan 2026-11-11-revert-closed-store-guard,
// Rev 4 P2-5 / X2; the Guard Request twin is lib/guard-requests/revert-reassign-actions.ts).
//
// ONE server action, TWO steps, NOT one transaction (the UI's copy says so):
//   (a) the SAME 3a closed-store revert the surface already runs, answering the confirm (`confirmClosedStore`): cancelMovement /
//       resubmitMovement / withdrawMovement, or returnBorrowedMovement for Borrowed "Return now". The guard goes back WITHOUT a store;
//   (b) only if (a) committed AND left the guard store-less (the server's own `restoredWithoutStore`): an assignment_order to the
//       picked store through the shared helper (submitMovement, invariant 10) with its four separate outcomes.
// A refused or unknown (a) never reaches (b). Authorization = the admin + Deployment-edit gate here AND the revert action's own gate AND
// submitMovement's own gates. No revalidatePath: the callers refresh once (useSafeRefresh) on success.

import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { precheckReassignLicence, reassignAfterUnassign } from '@/lib/movements/reassign-after-unassign'
import { reserveMovementQuota } from '@/lib/movements/quota-reservation'
import {
  cancelMovement,
  resubmitMovement,
  returnBorrowedMovement,
  withdrawMovement,
} from '@/app/dashboard/admin/deployment/guard-movement/actions'
import type { LicenceBlocked } from '@/lib/movements/licence-gate'
import type { RevertMovementReassignInput, RevertReassignResult } from './revert-reassign-types'

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

export async function revertMovementAndReassign(input: RevertMovementReassignInput): Promise<RevertReassignResult> {
  const access = await requireAdminSectionEdit('deployment', 'reassign guards')
  if (!access.ok) return { ok: false, error: access.error }
  if (!input.detachmentId) return { ok: false, error: 'Pick a store to reassign the guard to.' }
  if (!input.movementId) return { ok: false, error: 'Movement not found' }
  if ((input.kind === 'cancel' || input.kind === 'resubmit') && !input.fromStatus) return { ok: false, error: 'Movement not found' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // The movement quota, spent ONCE for both steps: reserved now (a spent quota refuses the whole two-step while nothing has changed) and
  // redeemed by submitMovement at step (b) instead of gating again (R1-B1: two spends refused (b) on the last slot, after (a) committed).
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const quota = await reserveMovementQuota(user.id)
  if (!quota.ok) return { ok: false, error: quota.error }

  // The target must be an open store BEFORE anything changes (the picker is active-only; this is the server's own look).
  const { data: target } = await sb.from('detachments').select('id, name, status').eq('id', input.detachmentId).maybeSingle()
  if (!target || !ACTIVE.has(String(target.status))) {
    return { ok: false, error: 'That store is not open. Pick an open store.' }
  }
  const storeName: string = typeof target.name === 'string' && target.name ? target.name : 'the picked store'

  const { data: row } = await sb.from('guard_movement_reports').select('id, guard_id').eq('id', input.movementId).maybeSingle()
  if (!row || typeof row.guard_id !== 'string') return { ok: false, error: 'Movement not found' }
  const guardId: string = row.guard_id

  // Step (b) is a posting of the same guard: ask for the licence reason NOW, before (a) commits, when only (b) needs it (R1-B1).
  const licenceRefusal = await precheckReassignLicence(sb, { guardId, detachmentId: input.detachmentId, licenceOverrideReason: input.licenceOverrideReason })
  if (licenceRefusal) return licenceRefusal

  // (a) The revert, answering the closed-store confirm. Anything but a clean commit (refused, busy, unknown) stops here: no (b).
  const reason = input.reason?.trim() ? input.reason.trim() : undefined
  type StepA = { ok: true; followUp?: string; restoredWithoutStore?: true; restoredStatus?: string; revertedToPriorState?: boolean; notice?: string; otherFollowUp?: string; leftAsIs?: { status: string; reason: 'already_there' | 'record_only' } } | { ok: false; error: string; outcomeUnknown?: true; licenceBlocked?: LicenceBlocked }
  let reverted: StepA
  // The editor's licence reason (sent only on the retry after `licenceBlocked`) rides both steps: step (b) is a posting of the same guard.
  const licenceOverrideReason = input.licenceOverrideReason
  if (input.kind === 'cancel') {
    reverted = await cancelMovement({ id: input.movementId, fromStatus: input.fromStatus!, reason, confirmClosedStore: true, licenceOverrideReason })
  } else if (input.kind === 'resubmit') {
    reverted = await resubmitMovement({ id: input.movementId, fromStatus: input.fromStatus!, reason, confirmClosedStore: true, licenceOverrideReason })
  } else if (input.kind === 'withdraw') {
    reverted = await withdrawMovement({ id: input.movementId, reason: reason ?? '', confirmClosedStore: true, licenceOverrideReason })
  } else {
    const fd = new FormData()
    fd.set('movementId', input.movementId)
    fd.set('confirmClosedStore', 'true')
    if (licenceOverrideReason) fd.set('licenceOverrideReason', licenceOverrideReason)
    reverted = await returnBorrowedMovement(fd)
  }
  if (!reverted.ok) {
    return {
      ok: false, error: reverted.error,
      ...(reverted.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
      ...(reverted.licenceBlocked ? { licenceBlocked: reverted.licenceBlocked } : {}),
    }
  }

  // A record-only / already-there result (#1752 A3) left the guard exactly as they were: nothing to reassign, and never the legacy "prior status
  // was not on file" wording. Its own fixed sentence is the message.
  if (reverted.leftAsIs) {
    return { ok: true, outcome: 'not_needed', message: reverted.followUp ?? 'The record was updated; the guard was left as they are, so nothing was reassigned.' }
  }

  // Otherwise (the store had reopened, the loan was only stamped, the guard is permanently out) there is nothing to reassign: never
  // file an order for a guard who is not store-less.
  if (!reverted.restoredWithoutStore) {
    return {
      ok: true, outcome: 'not_needed',
      message: reverted.followUp ?? reverted.notice ?? (reverted.revertedToPriorState === false
        ? "Reverted, but the guard's prior status was not on file (legacy row), so nothing was reassigned. Set the guard's status manually if needed."
        : 'Reverted. The guard was not left without a store, so nothing was reassigned.'),
    }
  }

  // (b) The assignment order (shared with the Guard Request revert).
  // The status step (a) left: the movement's prior status for a cancel / resubmit / withdraw (the funnel's own answer), 'on_duty' for Borrowed "Return now"
  // (gm_return_borrowed always restores on_duty). Unknown fails closed in reassignAfterUnassign.
  const restoredStatus = input.kind === 'return' ? 'on_duty' : (reverted.restoredStatus ?? null)
  const done = await reassignAfterUnassign(sb, { guardId, detachmentId: input.detachmentId, storeName, restoredStatus, quotaReservation: quota.reservation, licenceOverrideReason })
  if (done.outcome === 'store_less') {
    console.warn('[movement-revert-reassign] the assignment order was refused, the guard is left without a store', { movementId: input.movementId, guardId })
  }
  // Step (a)'s other warnings (an RBTD not reversed, a missing prior state, ...) must reach the admin whatever step (b) answered.
  return reverted.otherFollowUp ? { ...done, revertWarning: reverted.otherFollowUp } : done
}
