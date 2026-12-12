'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { revalidatePath } from 'next/cache'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import {
  getDutyCountBeforeLeave,
  getSameTypeLeaveCount30d,
  getThirdDayUpdates,
} from './decision-support'

/**
 * Every export here was reachable with no role check: the three fetchers below
 * had none at all, and the two writes further down had only `auth.getUser()`
 * ("is signed in"), which does not stop a guard from filing or deleting a
 * third-day call log against an arbitrary guard id.
 *
 * requireSupervisorOrAdmin() rather than requireSectionEdit('deployment'): the
 * RBTD registry form is driven from BOTH the admin movement queue and the
 * supervisor roster (submitGuardMovement), so the gate has to admit supervisors
 * while rejecting guards — which is exactly this helper's contract.
 */
// authz-ok: supervisor-reachable — supervisors-portal/roster/RosterTable.tsx imports this admin form directly (and lib/movements/form-registry.tsx drives it from both surfaces), so a section gate would deny its real audience; requireSupervisorOrAdmin is the correct axis
export async function fetchDutyCountBeforeLeave(
  guardId: string,
  leaveStartDate: string,
): Promise<number> {
  await requireSupervisorOrAdmin()
  return getDutyCountBeforeLeave(guardId, leaveStartDate)
}

// authz-ok: supervisor-reachable — supervisors-portal/roster/RosterTable.tsx imports this admin form directly (and lib/movements/form-registry.tsx drives it from both surfaces), so a section gate would deny its real audience; requireSupervisorOrAdmin is the correct axis
export async function fetchSameTypeLeaveCount30d(
  guardId: string,
  leaveMovementType: string,
  excludeMovementId: string | null,
): Promise<number> {
  await requireSupervisorOrAdmin()
  return getSameTypeLeaveCount30d(guardId, leaveMovementType, excludeMovementId)
}

// authz-ok: supervisor-reachable — supervisors-portal/roster/RosterTable.tsx imports this admin form directly (and lib/movements/form-registry.tsx drives it from both surfaces), so a section gate would deny its real audience; requireSupervisorOrAdmin is the correct axis
export async function fetchThirdDayUpdates(parentMovementId: string) {
  await requireSupervisorOrAdmin()
  return getThirdDayUpdates(parentMovementId)
}

export async function fileThirdDayUpdate(input: {
  guardId: string
  parentMovementId: string
  reportDate: string
  conditionUpdate: string | null
  contactedBy: string | null
  leaveType: 'sick' | 'emergency' | 'paternity' | 'maternity'
  attachmentUrl: string | null
  // Whether this update is being filed *after* the leave (the retroactive
  // RBTD-review path, which renders a "filed retroactively" badge) or *with*
  // the leave at filing time (the day-one path — NOT retroactive). Defaults to
  // true to preserve every existing caller (the RBTD modal + the live add).
  filedDuringRbtdReview?: boolean
}) {
  const { createClient } = await import('@/lib/supabase/server')
  const supabase = await createClient()
  // Role gate: this inserts against a client-supplied guardId, so "is signed in"
  // was not enough. (Its sibling deleteThirdDayUpdate is already safe by a
  // different route — it only deletes rows the caller submitted.)
  let user: { id: string }
  try {
    const access = await requireSupervisorOrAdmin()
    user = { id: access.userId }
  } catch {
    return { ok: false as const, error: 'Supervisor or admin access is required.' }
  }
  // requireSupervisorOrAdmin() above proves the role (and admits supervisors,
  // per the file-header note); requireSectionEdit is the classification axis
  // on top — it only narrows admins with a deployment write restriction, so
  // it's additive, not a replacement. 'deployment' because this form is
  // reached from guard-movement/forms/rbtd on both callers.
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false as const, error: gate.error }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('leave_3rd_day_status').insert({
    guard_id: input.guardId,
    submitted_by: user.id,
    leave_type: input.leaveType,
    report_date: input.reportDate,
    contacted_by: input.contactedBy,
    condition_update: input.conditionUpdate,
    parent_movement_id: input.parentMovementId,
    filed_during_rbtd_review: input.filedDuringRbtdReview ?? true,
    attachment_url: input.attachmentUrl,
  })

  if (error) {
    console.error('[rbtd/decision-support] fileThirdDayUpdate failed:', error)
    return { ok: false as const, error: retiredRefMessage(error) ?? error.message }
  }

  // Mirror the existing submit3rdDayUpdate revalidation surface area.
  revalidatePath('/dashboard/supervisors-portal/roster')
  revalidatePath('/dashboard/admin/deployment/guard-movement')

  return { ok: true as const }
}

/** Delete a leave_3rd_day_status row. Gated to the original submitter
 *  (per CLAUDE.md scope discipline — never let cross-user deletes happen
 *  silently). Returns ok+id on success, error otherwise.
 *
 *  Role gate added to match its creating sibling `fileThirdDayUpdate` above,
 *  which requires requireSupervisorOrAdmin(). Rows can only ever be created
 *  by that gated path, so the `row.submitted_by === user.id` check below
 *  already made this safe today — a plain guard has no row to own here, so
 *  this is defence-in-depth only. Adding the gate makes the invariant LOCAL
 *  to this function (true no matter how it's called) instead of INHERITED
 *  from a fact about a different function elsewhere in the file — a future
 *  edit to fileThirdDayUpdate's gate shouldn't silently reopen this one too.
 */
export async function deleteThirdDayUpdate(
  rowId: string,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  let user: { id: string }
  try {
    const access = await requireSupervisorOrAdmin()
    user = { id: access.userId }
  } catch {
    return { ok: false as const, error: 'Supervisor or admin access is required.' }
  }
  // See fileThirdDayUpdate for why this pairing and this section key.
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false as const, error: gate.error }
  const { createClient } = await import('@/lib/supabase/server')
  const supabase = await createClient()

  // Fetch the row first to verify ownership.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error: readErr } = await (supabase as any)
    .from('leave_3rd_day_status')
    .select('id, submitted_by')
    .eq('id', rowId)
    .maybeSingle()
  if (readErr) return { ok: false as const, error: readErr.message }
  if (!row) return { ok: false as const, error: 'Row not found' }
  if (row.submitted_by !== user.id) {
    return { ok: false as const, error: 'Only the original submitter can delete this update' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: delErr } = await (supabase as any)
    .from('leave_3rd_day_status')
    .delete()
    .eq('id', rowId)
  if (delErr) return { ok: false as const, error: delErr.message }

  revalidatePath('/dashboard/supervisors-portal/roster')
  revalidatePath('/dashboard/admin/deployment/guard-movement')

  return { ok: true as const, id: rowId }
}
