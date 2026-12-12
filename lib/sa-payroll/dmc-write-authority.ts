// Who may submit a given SA's payroll DMC.
//
// Since 20260930170000 no signed-in session can change sa_payroll_dmcs; the app
// writes submissions with the service role. So THIS check is what stands
// between "signed in" and "submitted someone's pay".
//
// The owner of the DMC's SA record (employees.user_id OR linked_user_ids, via
// findEmployeeIdForUserOrThrow) may submit their own. On someone else's behalf: admins
// only, through the same reports-admin edit gate as the review actions. The
// `supervisor` role is deliberately NOT an elevation — every SA account carries
// it (lib/roles.ts computeRolesForEmployeeType).

import type { SupabaseClient } from '@supabase/supabase-js'
import { findEmployeeIdForUserOrThrow } from '@/lib/auth'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { readFailed } from '@/lib/sa-payroll/read-failed'

export const DMC_AUTHORITY_UNCONFIRMED = 'Could not confirm your access — try again.'

// `reason` is the discriminant callers branch on; `error` is the SUBMIT wording. A caller with other wording (a cell
// edit) maps `reason`, never compares `error` text.
export type DmcRefusalReason = 'unconfirmed' | 'not_authorised' | 'no_sa_record' | 'not_own'
export type DmcSubmitAuthority = { ok: true; elevated: boolean } | { ok: false; reason: DmcRefusalReason; error: string }

export async function authorizeDmcSubmit(
  supabase: SupabaseClient,
  userId: string,
  dmcSaId: string,
): Promise<DmcSubmitAuthority> {
  // A failed employees read is unknown, not "no SA record": null would send an admin who is also an SA down the elevated
  // path, which waives the submit-after-period-end gate for their OWN period. Fail closed instead.
  let employeeId: string | null
  try {
    employeeId = await findEmployeeIdForUserOrThrow(supabase, userId)
  } catch {
    console.error('[sa-payroll] dmc authority employee read failed')
    return { ok: false, reason: 'unconfirmed', error: DMC_AUTHORITY_UNCONFIRMED }
  }
  if (employeeId && employeeId === dmcSaId) return { ok: true, elevated: false }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: profile, error: profileErr, status: profileStatus } = await (supabase as any)
    .from('profiles').select('roles, status').eq('id', userId).maybeSingle()
  // A failed read is unknown, not a profile with no roles (which would answer "you can only submit your own payroll").
  if (readFailed({ error: profileErr, status: profileStatus })) {
    console.error('[sa-payroll] dmc authority profile read failed', profileErr ?? { status: profileStatus })
    return { ok: false, reason: 'unconfirmed', error: DMC_AUTHORITY_UNCONFIRMED }
  }
  const roles: string[] = activeRolesOf(profile as { roles: string[] | null; status: string } | null)
  // isAdminRole = admin | super_admin | department_manager (same predicate as the Trash actions).
  if (isAdminRole(roles)) {
    const gate = await requireAdminSectionEdit('reports-admin', 'submit SA payroll on behalf of an SA.')
    if (!gate.ok) return { ok: false, reason: 'not_authorised', error: 'Not authorised to submit SA payroll.' }
    return { ok: true, elevated: true }
  }
  if (!employeeId) return { ok: false, reason: 'no_sa_record', error: 'No Security Assistant record is linked to your account.' }
  return { ok: false, reason: 'not_own', error: 'You can only submit your own payroll.' }
}
