'use server'

import { submitMovement } from '@/lib/movements/submit'
import { requireSupervisorOrAdmin, assertDetachmentAccess } from '@/lib/auth'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { requireSectionEdit } from '@/lib/admin-rbac/require'

// Thin wrapper — see lib/movements/submit.ts for the shared pipeline.
//
// This 'use server' export is its own POST endpoint: anyone with a session
// cookie could call it directly, not just users who reach it via the roster
// UI. submitMovement's own requireSectionEdit('deployment') call is an
// ADMIN-CLASSIFICATION gate, not a role gate — lib/admin-rbac/require.ts
// returns { ok: true } for every non-admin (see requireSectionEdit), so a
// plain guard sailed straight through it. The only other filter on this path
// is movement TYPE via canSupervisorFileMovement() — nothing stopped a guard
// from filing a pending guard_movement_reports row (on_sick_leave,
// under_investigation, awol_confirmed, backout, request_back_to_duty, …)
// against ANY guard at ANY detachment; RLS "gmv: insert own" only checks
// submitted_by = auth.uid(), not who the row is filed against. Gate the
// role here, matching justifyViolation's idiom in
// app/dashboard/supervisors-portal/manhour-audits/actions.ts.
//
// Detachment-scope check: the role gate above only proves "supervisor or
// admin", not "supervisor of THIS site" — until now a supervisor could still
// file a movement against any detachmentId the client sent in the FormData,
// for a guard they have no detachment_supervisors relationship to at all.
// assertDetachmentAccess admits admins unconditionally (loadSupervisorPortalAccess
// seeds an admin's detachmentIds with every detachment).
//
// Roster check: the detachment check above is not a guard check either. submitMovement runs isGuardOnRoster for every movement TYPE
// when the filer is not an admin (this wrapper passes supervisorScopeIds for it): a supervisor files only for a guard on their roster.
export async function submitGuardMovement(formData: FormData) {
  const access = await requireSupervisorOrAdmin()

  // RBAC v2: role gate proves supervisor-or-admin; requireSectionEdit narrows
  // WHICH admin, keyed to THIS calling page (reports-supervisor). submitMovement's
  // own inner gate stays on 'deployment' (no gatedBy): an admin filing from here
  // applies the movement at once (guard status flips), so the key follows the DATA,
  // not the page (same ruling as master-lists/stores/bulk-drift-actions.ts). An admin
  // therefore needs BOTH reports-supervisor and Deployment edit; the roster page hides
  // the movement controls from admins without Deployment edit.
  // Supervisors pass through requireSectionEdit untouched — admins only.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const detachmentId = formData.get('detachmentId')
  // A failed scope read leaves detachmentIds [] because nothing was read: "could not verify" (retryable), never "not assigned" (#2672).
  if (access.readFailed) return { ok: false, ...ROLE_CHECK_RETRY }
  if (typeof detachmentId !== 'string' || !(await assertDetachmentAccess(access, detachmentId))) {
    return { ok: false, error: 'You are not assigned to this detachment.' }
  }
  const res = await submitMovement(formData, { audience: 'supervisor', supervisorScopeIds: Array.from(access.detachmentIds) })
  // An admin's filing here can come back licence-blocked with canOverride, but this surface has no reason box (MovementPanel opens it for
  // the admin audience only, and this action never forwards a reason): never offer an override that goes nowhere; say where to file it.
  if (!res.ok && res.licenceBlocked?.canOverride) {
    return { ...res, error: `${res.error ?? ''}. To file it with a reason, use Deployment.`, licenceBlocked: { ...res.licenceBlocked, canOverride: false } }
  }
  return res
}
