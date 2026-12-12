'use server'

// "Reassign to an open store" on the closed-store revert confirm (plan 2026-11-11-revert-closed-store-guard, Rev 4 P2-5 / X2).
//
// ONE server action, TWO steps, NOT one transaction (stated plainly in the UI's copy too):
//   (a) the Guard Request revert (cancel / undo-approval) with the closed-store confirm, i.e. gm_revert_request_bound with
//       p_unassign_if_store_closed := true: the guard goes back WITHOUT a store;
//   (b) only if (a) committed AND left the guard store-less: an assignment_order to the picked store through submitMovement (invariant
//       10), whose own atomic funnel re-checks the target (open, and gm_closed_store_conflict through gm_file_movement).
// If (b) does not land, the guard stays store-less (3a's "Put back without a store" outcome, listed by the "Active guards with no store"
// anomaly) and the answer says so. The four step-(b) outcomes are kept apart (SubmitMovementResult, lib/movements/submit.ts):
//   applied | duplicate (re-read: a duplicate does NOT move the guard) | proven refusal | unknown (ONE re-read, never a retry).
// An unknown or refused (a) never reaches (b). Authorization = the admin + Deployment-edit gate here AND the revert's own gate AND
// submitMovement's own gates. No revalidatePath: the callers router.refresh() once on success.

import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { precheckReassignLicence, reassignAfterUnassign } from '@/lib/movements/reassign-after-unassign'
import { reserveMovementQuota } from '@/lib/movements/quota-reservation'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { cancelRequest, unapproveRequest } from './actions'
import type {
  RevertReassignInput,
  RevertReassignResult,
} from './revert-reassign-types'

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

export async function revertRequestAndReassign(input: RevertReassignInput): Promise<RevertReassignResult> {
  const access = await requireAdminSectionEdit('deployment', 'reassign guards')
  if (!access.ok) return { ok: false, error: access.error }
  if (!input.detachmentId) return { ok: false, error: 'Pick a store to reassign the guard to.' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // The revert's own quota (cancelRequest / unapproveRequest share it), then the movement quota step (b) spends (below).
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const limit = await gate('guard_request_decision', `user:${user.id}`, { userId: user.id, resourceType: 'guard_request' })
  if (!limit.allowed) {
    // raw-db-error-ok: rateLimitError builds our own fixed "too many requests" sentence; it is not a database error.
    return { ok: false, error: rateLimitError(limit, 'guard_request_decision').message }
  }
  // Step (b) files through submitMovement, which applies the separate movement quota: reserve that token now, once, so a spent quota
  // refuses the whole two-step while nothing has changed (#2139), and step (b) redeems the reservation instead of spending a second
  // token (R1-B1: on the last slot a second spend refused (b) after (a) had committed). The Guard Movement twin does the same.
  const quota = await reserveMovementQuota(user.id)
  if (!quota.ok) return { ok: false, error: quota.error }

  // The target must be an open store BEFORE anything changes (the picker is active-only; this is the server's own look). submitMovement
  // checks again at step (b), under the guard's lock.
  const { data: target } = await sb.from('detachments').select('id, name, status').eq('id', input.detachmentId).maybeSingle()
  if (!target || !ACTIVE.has(String(target.status))) {
    return { ok: false, error: 'That store is not open. Pick an open store.' }
  }
  const storeName: string = typeof target.name === 'string' && target.name ? target.name : 'the picked store'

  const { data: req } = await sb.from('guard_requests').select('id, subject_guard_id').eq('id', input.request_id).maybeSingle()
  if (!req || typeof req.subject_guard_id !== 'string') return { ok: false, error: 'Request not found' }
  const guardId: string = req.subject_guard_id

  // (a) The revert, answering the closed-store confirm. Anything but a clean commit (refused, busy, unknown) stops here: no (b).
  const reason = input.reason ?? null
  const licenceOverrideReason = input.licenceOverrideReason
  // Step (b) is a posting of the same guard: ask for the licence reason NOW, before (a) commits, when only (b) needs it (R1-B1).
  const licenceRefusal = await precheckReassignLicence(sb, { guardId, detachmentId: input.detachmentId, licenceOverrideReason })
  if (licenceRefusal) return licenceRefusal
  const { expectedMovementId, expectedRestoreDetachmentId } = input
  const reverted = input.kind === 'cancel'
    ? await cancelRequest({ request_id: input.request_id, reason, confirmClosedStore: true, licenceOverrideReason, expectedMovementId, expectedRestoreDetachmentId })
    : await unapproveRequest({ request_id: input.request_id, reason, confirmClosedStore: true, licenceOverrideReason, expectedMovementId, expectedRestoreDetachmentId })
  if (!reverted.ok) {
    return {
      ok: false, error: reverted.error,
      ...(reverted.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
      ...(reverted.licenceBlocked ? { licenceBlocked: reverted.licenceBlocked } : {}),
    }
  }

  // The server's own observation that the guard was put back WITHOUT a store. Otherwise (the store had reopened, or the guard is
  // permanently out) there is nothing to reassign: never file an order for a guard who is not store-less.
  if (!reverted.restoredWithoutStore) {
    return {
      ok: true, outcome: 'not_needed',
      message: reverted.followUp ?? 'Reverted. The guard went back to their store, so nothing was reassigned.',
    }
  }

  // (b) The assignment order (shared with the Guard Movement revert).
  // #3116 R1-B2 / R3: the restore is not always 'on_duty': an undone transfer whose home store closed keeps a still-covering leave (store NULL). The status is step (a)'s OWN answer (the RPC's
  // reply, written in the transaction that committed), never a read after the commit: a later change by another writer (a second undo, a move to reserve) is then caught by submitMovement's
  // lock-time expectedGuardStatus check (guard_changed). A leave fails closed in reassignAfterUnassign: nothing is filed.
  // A 'restored' reply without restored_status comes only from the pre-#3116 wrapper body, which always restores on_duty (the new body always sends the key).
  const restoredStatus: string = reverted.restoredStatus ?? 'on_duty'
  const done = await reassignAfterUnassign(sb, { guardId, detachmentId: input.detachmentId, storeName, restoredStatus, quotaReservation: quota.reservation, licenceOverrideReason })
  if (done.outcome === 'store_less') {
    console.warn('[guard-request-revert-reassign] the assignment order was refused, the guard is left without a store', { request_id: input.request_id, guardId })
  }
  // Step (a)'s other warnings (a kept movement, ...) must reach the admin whatever step (b) answered.
  return reverted.otherFollowUp ? { ...done, revertWarning: reverted.otherFollowUp } : done
}
