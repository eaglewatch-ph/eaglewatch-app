'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { isAdminRole } from '@/lib/roles'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canApproveDeviation } from '@/lib/deviations/approve-rights'

import type { NcClientKind } from '@/lib/deviations/noncompliance-view'

/**
 * What the client sends for a deviation row. These are LOOKUP HINTS for the `record_deviation_action` RPC, not trusted
 * values: the database re-finds the row by key + detachment + date + guard + client kind and stores its own guard, category
 * and kind, so a forged hint just fails to match.
 */
export type DeviationActionPayload = {
  deviationKey: string
  guardId: string | null
  detachmentId: string | null
  /** The row's work date (PHT yyyy-MM-dd); for a duty warning, the latest work date in its key. */
  rowDate: string
  clientKind: NcClientKind
}

export type ActionResult = { ok: true } | { error: string }

async function getRoles(): Promise<{ userId: string; roles: string[] } | { error: string }> {
  // Local JWT verification + the React-cache()'d roles reader instead of a
  // supabase.auth.getUser() network hop + inline profiles query — this is a
  // role-gated field write, the class lib/auth.ts documents as safe for local
  // verification, and getCurrentUserRoles dedupes with any sibling reader in
  // the same request.
  const user = await getAuthUser()
  if (!user) return { error: 'Not authenticated.' }
  const roles = await getCurrentUserRoles()
  return { userId: user.id, roles }
}

const SCOPE_ERROR = 'You can only record this for your own sites.'
const GONE_ERROR = 'This deviation is no longer available. Refresh and try again.'
const GENERIC_ERROR = 'Could not save. Try again.'

// Map by the Postgres error code, never the message. 42501 = not your site / no role; P0002 = the row does not exist for
// that site/date any more; 22023 and anything else = the generic retry text.
function errorFor(code: string | undefined): string {
  if (code === '42501') return SCOPE_ERROR
  if (code === 'P0002') return GONE_ERROR
  return GENERIC_ERROR
}

async function insertAction(
  payload: DeviationActionPayload,
  actionType: 'reason' | 'for_discipline' | 'approved',
  reason: string | null,
  userId: string,
): Promise<ActionResult> {
  const supabase = await createClient()
  // The only write path: the RPC checks the viewer's own-site scope, re-resolves the deviation row and stores the server's own
  // guard / category / kind. The session has no INSERT grant on deviation_actions any more.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('record_deviation_action', {
    p_deviation_key: payload.deviationKey,
    p_detachment_id: payload.detachmentId,
    p_row_date: payload.rowDate,
    p_guard_id: payload.guardId,
    p_client_kind: payload.clientKind,
    p_action_type: actionType,
    p_reason: reason,
  })
  if (error) {
    console.error('[deviation-actions] record failed', { code: error.code, action: actionType, detachmentId: payload.detachmentId, userId })
    return { error: errorFor(error.code) }
  }
  // RETURNS TABLE(id, guard_id): supabase-js hands back an array; the guard to refresh is the row the database resolved.
  const saved = Array.isArray(data) ? data[0] : data
  if (!saved) {
    console.error('[deviation-actions] record returned no row', { action: actionType, detachmentId: payload.detachmentId, userId })
    return { error: GENERIC_ERROR }
  }
  const guardId: string | null = saved.guard_id ?? null
  // Refresh both dashboards + the per-employee pages so the new tag is visible.
  revalidatePath('/dashboard/reports/securityassistant/mcdonalds/noncompliance')
  revalidatePath('/dashboard/reports/securityassistant/planet-sports/noncompliance')
  if (guardId) {
    revalidatePath(`/dashboard/employees/${guardId}/deviations`)
    revalidatePath(`/dashboard/employees/${guardId}/consecutive-duty`)
  }
  return { ok: true }
}

// authz-ok: role-checked — inline isAdminRole(roles) || sa/supervisor fast check; the record_deviation_action RPC repeats the role
// check and enforces the viewer's own-site scope (viewer_scope_detachment_ids) and the row identity.
export async function recordDeviationReason(
  payload: DeviationActionPayload,
  reasonText: string,
): Promise<ActionResult> {
  const reason = (reasonText ?? '').trim()
  if (!reason) return { error: 'Reason cannot be empty.' }
  const auth = await getRoles()
  if ('error' in auth) return { error: auth.error }
  const allowed = isAdminRole(auth.roles) || auth.roles.some((r) => ['sa', 'supervisor'].includes(r))
  if (!allowed) return { error: 'You don\'t have permission to add a reason.' }
  return insertAction(payload, 'reason', reason, auth.userId)
}

// authz-ok: role-checked — inline isAdminRole(roles) || sa/supervisor fast check; the record_deviation_action RPC repeats the role
// check and enforces the viewer's own-site scope (viewer_scope_detachment_ids) and the row identity.
export async function markForDiscipline(payload: DeviationActionPayload): Promise<ActionResult> {
  const auth = await getRoles()
  if ('error' in auth) return { error: auth.error }
  const allowed = isAdminRole(auth.roles) || auth.roles.some((r) => ['sa', 'supervisor'].includes(r))
  if (!allowed) return { error: 'You don\'t have permission to tag for discipline.' }
  return insertAction(payload, 'for_discipline', null, auth.userId)
}

// authz-ok: section-gated — canApproveDeviation (admin tier holding view + edit on reports-sa, the 7th-Day Duty approver rule); a denial throws.
// The record_deviation_action RPC repeats the rule (is_admin_tier() + can_edit_reports_sa_section()) and enforces the row identity. An SA or
// supervisor can no longer approve, not even their own justification (owner 2026-12-21).
export async function approveDeviation(
  payload: DeviationActionPayload,
  reasonText: string,
): Promise<ActionResult> {
  const access = await getAdminAccess()
  if (!canApproveDeviation(access)) throw new Error('Forbidden: approving a deviation needs an admin with edit access to SA reports')
  const reason = (reasonText ?? '').trim()
  if (!reason) return { error: 'Approval reason is required.' }
  return insertAction(payload, 'approved', reason, access!.userId)
}
