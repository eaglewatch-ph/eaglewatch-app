import 'server-only'

// Step (b) of "Reassign to an open store" (plan 2026-11-11-revert-closed-store-guard, Rev 4 P2-5 / X2), shared by the Guard Request
// revert (lib/guard-requests/revert-reassign-actions.ts) and the Guard Movement revert (lib/movements/revert-reassign-actions.ts).
//
// Runs ONLY after step (a), a revert that committed with the guard left store-less (the caller checked the server's own
// `restoredWithoutStore`): files an assignment_order to the picked open store through submitMovement (invariant 10), whose own atomic
// funnel re-checks the target (open, and gm_closed_store_conflict through gm_file_movement). The four outcomes are kept apart
// (SubmitMovementResult, lib/movements/submit.ts): applied | duplicate (re-read: a duplicate does NOT move the guard) | proven refusal
// | unknown (ONE re-read, never a second filing). Fixed copy only, never exception text. No logging here: the caller logs the
// `store_less` outcome with its own ids.

import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { MovementQuotaReservation } from '@/lib/movements/quota-reservation'
import { submitMovement } from '@/lib/movements/submit'
import { LICENCE_REASON_MAX, licenceBlockMessage, normalizeLicenceReason, precheckLicencePosting, type LicenceBlocked } from '@/lib/movements/licence-gate'
import { EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses'

// The statuses an Assignment Order may take a guard from: the same set bulk apply uses (v_assignable in bulk_apply_guard_movement, ASSIGNABLE in
// lib/employees/bulk-movements.ts). An Assignment Order always sets on_duty, so a guard step (a) restored to suspended / a leave / under investigation
// must NOT be filed here (R1-F3): they keep that status and are reassigned from their own page.
const ASSIGNABLE = new Set<string>(EMPLOYEE_ASSIGNABLE_STATUSES)

export const NO_STORE_HREF = '/dashboard/admin/anomalies/active-guards-no-store'

export type ReassignAfterUnassignResult = {
  ok: true
  /** reassigned: the guard is on the picked store. store_less: the order was refused. duplicate_pending: an identical earlier order has
   *  not moved the guard. unconfirmed: the filing's reply was lost and the guard is not on the picked store (as far as one read can tell).
   *  guard_changed (R1-B1): between step (a) and step (b) the guard's status changed or they were given a store; nothing was filed. */
  outcome: 'reassigned' | 'store_less' | 'duplicate_pending' | 'unconfirmed' | 'guard_changed'
  message: string
  link?: { label: string; href: string }
}

/**
 * R1-B1 (#2435): ask whether step (b)'s posting would be licence-blocked BEFORE step (a) commits, with the same database check submitMovement
 * runs (precheckLicencePosting; the database stays the final authority). Step (a) can need no override (a borrowed return, a revert to no store)
 * while step (b) does; without this the revert committed and the refusal was flattened into `store_less`, so the editor was never asked for the
 * reason. A refusal here changed nothing: the caller returns it, and the reason-box retry (licenceOverrideReason) re-runs BOTH steps.
 * Returns null to go ahead (a usable 1-500 character reason is in hand, report mode, or the licence is valid / pending renewal). Step (b) is judged
 * as the posting it WILL be after step (a) (the guard store-less), so the RPC's verdict for the guard's CURRENT row (posting:false when they are
 * already posted at the picked store) is not relied on: an expired / missing licence in enforce mode asks for the reason.
 */
export async function precheckReassignLicence(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  input: { guardId: string; detachmentId: string; licenceOverrideReason?: string },
): Promise<{ ok: false; error: string; licenceBlocked?: LicenceBlocked } | null> {
  // R2-B2: an overlength reason is not "in hand" (the SQL issuer refuses it at step (b), after (a) committed); the box re-asks, and it enforces the cap.
  const reason = normalizeLicenceReason(input.licenceOverrideReason)
  if (reason && reason.length <= LICENCE_REASON_MAX) return null
  const pre = await precheckLicencePosting(sb, input.guardId, { status: 'on_duty', detachment_id: input.detachmentId })
  if (!pre.ok) {
    console.error('[movements] licence pre-check failed, nothing changed', { kind: 'licence_check', guardId: input.guardId })
    return { ok: false, error: pre.message }
  }
  if (pre.check.mode !== 'enforce' || (pre.check.state !== 'expired' && pre.check.state !== 'missing')) return null
  const state = pre.check.state
  return {
    ok: false,
    error: licenceBlockMessage(state, pre.check.date),
    licenceBlocked: { state, date: pre.check.date, canOverride: pre.check.canOverride, unprovable: false },
  }
}

export async function reassignAfterUnassign(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  /** `restoredStatus`: the status step (a) restored (the server's own answer; null = unknown, which fails closed: nothing is filed). */
  input: {
    guardId: string; detachmentId: string; storeName: string; restoredStatus: string | null
    /** The movement_submit token the caller's pre-check already spent (reserveMovementQuota): submitMovement redeems it, never spends a second. */
    quotaReservation?: MovementQuotaReservation
    /** The editor's licence override reason (step (b) is a posting of the same guard, so it needs the reason step (a) got). */
    licenceOverrideReason?: string
  },
): Promise<ReassignAfterUnassignResult> {
  const { guardId, detachmentId, storeName, restoredStatus, quotaReservation, licenceOverrideReason } = input
  const guardLink = { label: 'Open the guard', href: `/dashboard/admin/human-resources/employees/${guardId}` }

  // R1-F3: never turn a restored suspended / on-leave / unknown-status guard On Duty. The revert stands, the guard keeps their status.
  if (restoredStatus === null || !ASSIGNABLE.has(restoredStatus)) {
    return {
      ok: true, outcome: 'store_less',
      message: 'Reverted; the guard keeps their previous status and has no store yet. That status cannot take an Assignment Order, so open the guard to reassign them.',
      link: guardLink,
    }
  }

  const fd = new FormData()
  fd.set('guardId', guardId)
  fd.set('movementType', 'assignment_order')
  fd.set('detachmentId', detachmentId)
  fd.set('effectiveDate', getRequestTodayPHT())
  // R1-B1: file only if, under the guard's lock, the guard still has the status step (a) restored AND still has no store.
  const filed = await submitMovement(fd, { audience: 'admin', revalidate: false, expectedGuardStatus: restoredStatus, requireNoStore: true, quotaReservation, licenceOverrideReason })

  const applied: ReassignAfterUnassignResult = { ok: true, outcome: 'reassigned', message: `Reverted and reassigned to ${storeName}.` }
  /** One read of where the guard is now; `undefined` when it could not be read. */
  const reread = async (): Promise<string | null | undefined> => {
    const { data, error } = await sb.from('employees').select('detachment_id').eq('id', guardId).maybeSingle()
    if (error || !data) return undefined
    return typeof data.detachment_id === 'string' ? data.detachment_id : null
  }

  if (filed.ok && !filed.isDuplicate) return applied
  if (filed.ok) {
    // An earlier identical order exists and the duplicate branch did NOT move the guard: look, never assume.
    if ((await reread()) === detachmentId) return applied
    return {
      ok: true, outcome: 'duplicate_pending',
      message: `Reverted; an Assignment Order to ${storeName} already exists but hasn't moved the guard yet.`,
      link: { label: 'Open the movement', href: `/dashboard/admin/deployment/guard-movement/${filed.id}` },
    }
  }
  if (!filed.ok && filed.guardChanged) {
    // A proven conflict (nothing written): another admin changed the guard since the undo. Never overwrite their change.
    return {
      ok: true, outcome: 'guard_changed',
      message: 'Reverted, but the guard changed since the undo (a store was set or their status changed), so nothing was reassigned. Open the guard to reassign them.',
      link: guardLink,
    }
  }
  if (filed.outcomeUnknown) {
    // The reply proved nothing: ONE re-read, never a second filing.
    if ((await reread()) === detachmentId) return applied
    return {
      ok: true, outcome: 'unconfirmed',
      message: "Reverted; we couldn't confirm the reassign, check the guard before trying again.",
      link: guardLink,
    }
  }
  // A proven refusal: the revert stands, the guard has no store yet.
  return {
    ok: true, outcome: 'store_less',
    message: `Reverted; the guard has no store yet: the assignment order to ${storeName} could not be filed. Pick a store from the list of guards with no store.`,
    link: { label: 'Open the list', href: NO_STORE_HREF },
  }
}
