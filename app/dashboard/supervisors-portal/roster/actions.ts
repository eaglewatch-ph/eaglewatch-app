'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { todayPHT } from '@/lib/datetime/pht'
import { requireSupervisorOrAdmin, type SupervisorPortalAccess } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'

/**
 * Scope gate for every roster action below.
 *
 * These actions take a `guardId` straight from the client, and three of them
 * (delete3rdDayLog, setGuardPosition, setGuardRemarks) previously had NO
 * authorization check of any kind — not even `auth.getUser()`. The page is
 * gated (requireSupervisorOrAdminPage) but a server action is its own public
 * entry point, so the page gate protects nothing here: any signed-in user,
 * including a guard, could edit or delete another detachment's records by
 * calling the action directly with an arbitrary id.
 *
 * The rule mirrors what the roster page already shows: the page filters guards
 * by `employees.detachment_id IN scopeIds` (resolveRosterScope over
 * access.detachmentIds), so an action may touch exactly the guards its caller
 * can already see. Admins keep full reach — `access.detachmentIds` is every
 * detachment for them, and the isAdmin short-circuit also covers guards whose
 * detachment_id is null (unassigned), which no supervisor scope contains.
 *
 * Returns a result rather than throwing: requireSupervisorOrAdmin() throws, but
 * every caller in RosterTable/TableCells reads `{ ok, error }` (CLAUDE.md
 * invariant #7), and a thrown action surfaces as an opaque 500.
 */
async function requireGuardInScope(
  supabase: Awaited<ReturnType<typeof createClient>>,
  guardId: string,
): Promise<{ ok: true; access: SupervisorPortalAccess } | { ok: false; error: string }> {
  let access: SupervisorPortalAccess
  try {
    access = await requireSupervisorOrAdmin()
  } catch {
    return { ok: false, error: 'Supervisor or admin access is required.' }
  }
  if (access.isAdmin) return { ok: true, access }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('employees')
    .select('detachment_id')
    .eq('id', guardId)
    .maybeSingle()
  const detachmentId = data?.detachment_id as string | null | undefined
  // A failed scope read leaves detachmentIds [] because nothing was read: "could not verify" (retryable), never "not assigned" (#2672).
  if (access.readFailed) return { ok: false, ...ROLE_CHECK_RETRY }
  if (!detachmentId || !access.detachmentIds.includes(detachmentId)) {
    return { ok: false, error: 'That guard is not in your assigned detachments.' }
  }
  return { ok: true, access }
}

export async function list3rdDayLogs(guardId: string) {
  if (!guardId) return { ok: false, error: 'Missing guardId', logs: [] as any[] }
  const supabase = await createClient()
  // Read, but it returns the contact person and phone number recorded for a
  // guard on leave — scoped like the writes below.
  const view = await requireSectionView('reports-supervisor')
  if (!view.ok) return { ok: false, error: view.error, logs: [] as any[] }
  const scope = await requireGuardInScope(supabase, guardId)
  if (!scope.ok) return { ok: false, error: scope.error, logs: [] as any[] }
  const { data, error } = await (supabase as any)
    .from('leave_3rd_day_status')
    .select('id, report_date, contacted_by, contact_number, condition_update, created_at')
    .eq('guard_id', guardId)
    .order('report_date', { ascending: false })
    .order('created_at', { ascending: false })
  if (error) return { ok: false, error: error.message, logs: [] }
  return { ok: true, logs: (data ?? []) as any[] }
}

export async function delete3rdDayLog(id: string) {
  if (!id) return { ok: false, error: 'Missing id' }
  const supabase = await createClient()
  // The subject here is a log id, not a guard id — resolve the owning guard
  // first, then apply the same scope rule.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: log } = await (supabase as any)
    .from('leave_3rd_day_status').select('guard_id').eq('id', id).maybeSingle()
  if (!log?.guard_id) return { ok: false, error: 'Log not found.' }
  const scope = await requireGuardInScope(supabase, log.guard_id as string)
  if (!scope.ok) return { ok: false, error: scope.error }

  // RBAC v2: requireGuardInScope proves supervisor-or-admin + detachment
  // scope; requireSectionEdit narrows WHICH admin, keyed to this page's
  // section (reports-supervisor). Supervisors pass through requireSectionEdit
  // untouched — this constrains admins only.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const { error } = await (supabase as any).from('leave_3rd_day_status').delete().eq('id', id)
  if (error) return { ok: false, error: error.message }
  revalidatePath('/dashboard/supervisors-portal/roster')
  return { ok: true }
}

export async function submit3rdDayUpdate(formData: FormData) {
  const guardId = String(formData.get('guardId') ?? '')
  const leaveType = String(formData.get('leaveType') ?? 'sick')
  const reportDate = String(formData.get('reportDate') ?? todayPHT())
  const contactedBy = String(formData.get('contactedBy') ?? '').trim()
  const contactNumber = String(formData.get('contactNumber') ?? '').trim()
  const remarks = String(formData.get('remarks') ?? '').trim()

  if (!guardId || !contactedBy) return { ok: false, error: 'Missing fields' }

  const supabase = await createClient()
  const scope = await requireGuardInScope(supabase, guardId)
  if (!scope.ok) return { ok: false, error: scope.error }

  // See delete3rdDayLog for why this pairing and this section key.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const user = { id: scope.access.userId }

  // Link the call to the guard's active SL/EL/Pat/Mat parent movement so the
  // RBTD screening can count calls per leave instance.
  const LEAVE_TYPE_TO_MOVEMENT: Record<string, string[]> = {
    sick:       ['on_sick_leave'],
    emergency:  ['on_emergency_leave'],
    paternity:  ['on_paternity_leave'],
    maternity:  ['on_maternity_leave'],
  }
  const candidateMovements = LEAVE_TYPE_TO_MOVEMENT[leaveType] ?? []
  let parentMovementId: string | null = null
  if (candidateMovements.length > 0) {
    const { data: parent } = await (supabase as any)
      .from('guard_movement_reports')
      .select('id, created_at')
      .eq('guard_id', guardId)
      .eq('review_status', 'acknowledged')
      .in('movement_type', candidateMovements)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (parent?.id) {
      // Confirm no later closer. Admin Assignment Order returns are 'deployed',
      // never 'acknowledged', so the closer must accept both applied states —
      // only assignment_order is ever 'deployed', so no other type leaks in.
      const { data: closer } = await (supabase as any)
        .from('guard_movement_reports')
        .select('id')
        .eq('guard_id', guardId)
        .in('review_status', ['acknowledged', 'deployed'])
        .gt('created_at', parent.created_at)
        .in('movement_type', [
          'assignment_order','request_back_to_duty','awol_confirmed',
          'resigned','dismissed','deceased','backout',
        ])
        .limit(1)
        .maybeSingle()
      if (!closer) parentMovementId = parent.id
    }
  }

  const { error } = await (supabase as any).from('leave_3rd_day_status').insert({
    guard_id: guardId,
    submitted_by: user.id,
    leave_type: leaveType,
    report_date: reportDate,
    contacted_by: contactedBy,
    contact_number: contactNumber || null,
    condition_update: remarks || null,
    parent_movement_id: parentMovementId,
  })
  if (error) return { ok: false, error: error.message }
  revalidatePath('/dashboard/supervisors-portal/roster')
  revalidatePath('/dashboard/admin/deployment/guard-movement')
  return { ok: true }
}

export async function setGuardPosition(formData: FormData) {
  const guardId = String(formData.get('guardId') ?? '')
  const position = String(formData.get('position') ?? '')
  if (!guardId) return { ok: false, error: 'Missing guardId' }
  const supabase = await createClient()
  const scope = await requireGuardInScope(supabase, guardId)
  if (!scope.ok) return { ok: false, error: scope.error }

  // See delete3rdDayLog for why this pairing and this section key.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const { error } = await (supabase as any).from('employees').update({ position: position || null }).eq('id', guardId)
  if (error) return { ok: false, error: error.message }
  revalidatePath('/dashboard/supervisors-portal/roster')
  return { ok: true }
}

export async function setGuardRemarks(formData: FormData) {
  const guardId = String(formData.get('guardId') ?? '')
  const remarks = String(formData.get('remarks') ?? '')
  if (!guardId) return { ok: false, error: 'Missing guardId' }
  const supabase = await createClient()
  const scope = await requireGuardInScope(supabase, guardId)
  if (!scope.ok) return { ok: false, error: scope.error }

  // See delete3rdDayLog for why this pairing and this section key.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const { error } = await (supabase as any)
    .from('employees')
    .update({ remarks: remarks || null, remarks_updated_at: new Date().toISOString() })
    .eq('id', guardId)
  if (error) return { ok: false, error: error.message }
  revalidatePath('/dashboard/supervisors-portal/roster')
  return { ok: true }
}

// The old lightweight `requestBackToDuty` (which wrote a `back_to_duty_requests`
// row) was removed: the supervisor roster now files the full Request Back to
// Duty movement via the registry form → submitGuardMovement, the same path the
// admin queue uses. `submitLeaveApplication` (#1586) went the same way: it had no
// caller, since leave is filed through the request_*_leave movements. The legacy
// `back_to_duty_requests` read in page.tsx is now
// inert (its `latestBackToDutyStatus` field has no render consumer).
