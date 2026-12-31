// lib/reports/filing-gates.ts
//
// AI grammar filing-time gates (spec §17.5.1), extracted VERBATIM from the
// surfaces named on each export (gateCiFiling has since gained a role + section
// check — see its comment) so checkFilingGrammar (lib/ai-grammar/filing.ts)
// and the real save action share one implementation. Each gate keeps its
// source's exact throwing/redirecting behavior — a caller that wants a
// graceful, non-navigating deny (checkFilingGrammar only) wraps the call in
// its own try/catch; these gates do not do that themselves, so replacing a
// save action's inline check with a gate call changes nothing about what that
// action does on denial. All nine names are in REAL_GATES
// (scripts/check-action-authz.mjs).
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireUser, requireAdmin, findEmployeeIdForUserRead, getAuthUser, getMyProfileRead, activeRoles } from '@/lib/auth'
import { aliasMatchOr } from '@/lib/auth-link'
import { LOGIN_NOT_ACTIVE_BODY } from '@/lib/auth/account-gate'
import { employeeReadFailed } from '@/lib/auth/employee-link'
import { requireSectionEdit, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { requireDisciplineEditor, type AdminAccess } from '@/lib/admin-rbac/access'
import { requireSupervisorCoverageOrAdmin, type DarScopeAccess } from '@/lib/dar-scope'
import { hasSuperAdminRole, isAdminRole, activeRolesOf } from '@/lib/roles'
import { canFileCi, CI_FILING_DENIED } from '@/lib/critical-incidents/filing-role'
import { canOpenSoundoffInspection, ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'

type Gate<T extends object = object> = { ok: true } & T
// `reason` is set only by the inspection gates, so an action can tell a role denial
// ('role') or a failed profile read ('unverified', with `retryAfter`) from the other
// eligibility denials and act on them before its replay short-circuit.
type Deny = { ok: false; error: string; retryAfter?: number; reason?: 'role' | 'unverified' }
const UNVERIFIED: Deny = { ok: false, ...ROLE_CHECK_RETRY, reason: 'unverified' }

// A section-gate refusal as a Deny. A failed profile read (retryAfter) stays retryable — 'unverified', with its retryAfter — so an
// action returns it before its replay short-circuit and a queued submission is not failed for good (see PROFILE_READ_RETRY).
function sectionDeny(g: { error: string; retryAfter?: number }): Deny {
  return g.retryAfter != null
    ? { ok: false, error: g.error, retryAfter: g.retryAfter, reason: 'unverified' }
    : { ok: false, error: g.error }
}

// ── CI (submitSACriticalIncident) ───────────────────────────────────────────
// Was verbatim from critical-incident/actions.ts:928–949 (user + linked
// employee only). 2026-10-06 (P1-4): a filing ROLE check comes first — SA or
// admin tier only — and the reports-sa EDIT gate last, like gateInspectionFiling.
export async function gateCiFiling(): Promise<Gate<{ userId: string; employeeId: string }> | Deny> {
  const supabase = await createClient()
  const user = await requireUser()
  // ONE read answers both questions, so they cannot disagree: a failed read leaves the roles empty, which would read as a
  // role denial — it is "could not verify" (retryable) instead; a non-active profile has no actable roles (activeRoles).
  const read = await getMyProfileRead()
  if (read.readFailed) return UNVERIFIED
  if (!canFileCi(activeRoles(read.profile))) return { ok: false, error: CI_FILING_DENIED }
  // A failed employees read is "could not verify" (retryable), never "no employee linked" (#2096): on an offline replay the
  // latter is a permanent failure of a queued Critical Incident that is in fact linked.
  const link = await findEmployeeIdForUserRead(supabase, user.id)
  if (link.readFailed) return UNVERIFIED
  const saId = link.employeeId
  if (!saId) return { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
  const sectionGate = await requireSectionEdit('reports-sa')
  if (!sectionGate.ok) return sectionDeny(sectionGate)
  return { ok: true, userId: user.id, employeeId: saId }
}

// ── UIR create (submitGuardUIR) ─────────────────────────────────────────────
// Verbatim from guard/uir/actions.ts:30–57 minus the idempotency probe.
// The report's store is NOT taken from the guard's home-store link (employees.store_id can point at another site, #2666):
// the post the guard picks (detachment_id) decides the client.
export async function gateGuardUirFiling(): Promise<Gate<{ userId: string; employeeId: string }> | Deny> {
  const supabase = await createClient()
  const user = await requireUser()
  const guardRes = await supabase
    .from('employees').select('id').or(aliasMatchOr(user.id)).eq('employee_type', 'guard').single()
  // A failed read is "could not verify" (retryable), never "No Guard record" (a permanent failure on replay, #2096); .single()'s
  // PGRST116 (no / ambiguous row) is the genuine no-link.
  if (employeeReadFailed(guardRes)) return UNVERIFIED
  const guard = guardRes.data
  if (!guard) {
    // A login that is not active reads no guard row: answer retryably, or a queued report fails for good (#716).
    const read = await getMyProfileRead()
    if (read.readFailed) return UNVERIFIED
    if (read.profile && read.profile.status !== 'active') {
      return { ok: false, error: LOGIN_NOT_ACTIVE_BODY, retryAfter: 60, reason: 'unverified' }
    }
    return { ok: false, error: 'No Guard record is linked to your account.' }
  }
  const row = guard as { id: string }
  return { ok: true, userId: user.id, employeeId: row.id }
}

// ── UIR resubmit (resubmitGuardUIR) ─────────────────────────────────────────
// Verbatim from guard/uir/actions.ts:146–168 (own UIR, currently for_revision).
export type GuardUirResubmitRow = { id: string; review_status: string; submitted_by: string; revision_count: number }
export async function gateGuardUirResubmit(
  id: string,
): Promise<Gate<{ userId: string; row: GuardUirResubmitRow }> | Deny> {
  const user = await getAuthUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const supabase = await createClient()
  const { data: existing } = await (supabase as any)
    .from('guard_uirs')
    .select('id, review_status, submitted_by, revision_count')
    .eq('id', id)
    .eq('submitted_by', user.id)
    .is('deleted_at', null)
    .maybeSingle()
  if (!existing) return { ok: false, error: 'UIR not found or not yours.' }
  if (existing.review_status !== 'for_revision') return { ok: false, error: 'This UIR is not awaiting revision.' }
  return { ok: true, userId: user.id, row: existing as GuardUirResubmitRow }
}

// ── IAS save (saveIasRecord) ────────────────────────────────────────────────
// requireAdminSectionEdit('deployment') is verbatim from actions-ias.ts:39.
// The not-voided/not-DO-signed check is NEW — O5's lock; saveIasRecord does not
// do it (it is consulted only by checkFilingGrammar). The acknowledgment-freeze
// below IS in saveIasRecord and is mirrored.
// (this gate is consulted by checkFilingGrammar; saveIasRecord's own INSERT/
// UPDATE behavior is deliberately unchanged — it still accepts edits to a
// finalized record today, spec §17.1 O5 note).
export async function gateIasSave(existingId: string | null): Promise<Gate | Deny> {
  const gate = await requireAdminSectionEdit('deployment', 'file or edit an IAS record')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!existingId) return { ok: true }
  const admin = createAdminClient() as any
  const { data: rec } = await admin
    .from('ias_records').select('voided_at, discipline_officer_signed_at').eq('id', existingId).maybeSingle()
  if (!rec) return { ok: false, error: 'IAS record not found.' }
  if (rec.voided_at) return { ok: false, error: 'This IAS is voided — un-void it before editing.' }
  if (rec.discipline_officer_signed_at) {
    return { ok: false, error: 'This case is finalized (Discipline signed). Void and re-file to change it.' }
  }
  // Acknowledgment-freeze: saveIasRecord (actions-ias.ts) refuses an update once
  // the parent RBTD movement is acknowledged — mirror it so a filing check is not
  // offered (and a paid model call not made) for a save that will be refused.
  const { data: parent } = await admin
    .from('ias_records')
    .select('parent_movement_id, guard_movement_reports!parent_movement_id(review_status)')
    .eq('id', existingId)
    .maybeSingle()
  if (parent?.guard_movement_reports?.review_status === 'acknowledged') {
    return { ok: false, error: 'IAS is frozen — parent RBTD already acknowledged' }
  }
  return { ok: true }
}

// ── IAS edit (editIasIncident) ──────────────────────────────────────────────
// Verbatim from lib/ias/correction-actions.ts:121–134. Returns the
// discipline-editor access (not just ok:true) — editIasIncident (Task C7)
// needs `access.userId` for the audit log / recorder actor and would
// otherwise have to call requireDisciplineEditor() a second time.
export async function gateIasIncidentEdit(iasId: string): Promise<Gate<{ access: AdminAccess }> | Deny> {
  const gate = await requireDisciplineEditor()
  if (!gate.ok) return { ok: false, error: gate.error }
  const admin = createAdminClient() as any
  const { data: rec } = await admin
    .from('ias_records').select('id, voided_at, discipline_officer_signed_at').eq('id', iasId).maybeSingle()
  if (!rec) return { ok: false, error: 'IAS record not found.' }
  if (rec.voided_at) return { ok: false, error: 'This IAS is voided — un-void it before editing.' }
  if (rec.discipline_officer_signed_at) {
    return { ok: false, error: 'This case is finalized (Discipline signed). Void and re-file to change it.' }
  }
  return { ok: true, access: gate.access }
}

// ── Inspection create (submitSAInspectionSP, both tables) ──────────────────
// Verbatim from mcdonalds/inspection/actions.ts:102–148 (the planet-sports
// submit twin has the same check) minus the idempotency probe. `table` selects only the
// error-message/report_ref context — the check itself does not depend on it.
export async function gateInspectionFiling(
  table: 'sa_inspections_sp' | 'sa_inspections_planet_sports_sp',
): Promise<Gate<{ userId: string; employeeId: string | null; isAdmin: boolean }> | Deny> {
  const supabase = await createClient()
  const user = await requireUser()
  const [link, { data: profile, error: profileError }] = await Promise.all([
    findEmployeeIdForUserRead(supabase, user.id),
    supabase.from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[] | null; status: string }>(),
  ])
  // Owner decision 2026-10-06 (supervisor-inspection-writes): filing an
  // inspection is for SAs and the admin tier. Keyed on canOpenSoundoffInspection,
  // never on "is a supervisor": every real SA also carries `supervisor`. Also
  // what checkFilingGrammar consults, so a user who cannot file gets no
  // grammar pre-check either. A failed profile read is "could not verify" (retryable),
  // never "Not allowed."; a missing row stays fail-closed.
  if (profileError) return UNVERIFIED
  const roles = activeRolesOf(profile)
  if (!canOpenSoundoffInspection(roles)) return { ok: false, error: 'Not allowed.', reason: 'role' }
  // A failed employees read is "could not verify" too (#2096), checked after the role denial and for a super admin as well:
  // their link is unknown, not absent, so filing with employeeId null could mis-attribute a linked super admin.
  if (link.readFailed) return UNVERIFIED
  const saId = link.employeeId
  if (!saId && !hasSuperAdminRole(roles)) {
    return { ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' }
  }
  const sectionGate = await requireSectionEdit('reports-sa')
  if (!sectionGate.ok) return sectionDeny(sectionGate)
  // isAdmin (tier, not the literal role) lets the SP actions skip the visit-date window / payroll-lock checks.
  return { ok: true, userId: user.id, employeeId: saId, isAdmin: isAdminRole(roles) }
}

// ── Inspection edit (updateSAInspectionSP, both tables) ─────────────────────
// From updateSAInspectionSP in mcdonalds/inspection/actions.ts and
// planet-sports/inspection/actions.ts. Both tables filter deleted_at (2d — the
// Planet Sports twin used not to, letting an SA edit a trashed inspection).
// Both actions select submitted_by + photo_url, so the fetched row is returned
// (C8 needs no second read).
export type InspectionEditRow = {
  submitted_by: string; photo_url: string | null
  // The stored store: an edit may keep it without a client check, but never clear it.
  store_id: string | null
  // The stored visit span: the SP actions branch on dated vs legacy (NULL dates) before building the patch.
  visit_date: string | null; end_date: string | null; start_time: string | null; end_time: string | null
}
export async function gateInspectionEdit(
  table: 'sa_inspections_sp' | 'sa_inspections_planet_sports_sp',
  id: string,
): Promise<Gate<{ row: InspectionEditRow; isAdmin: boolean }> | Deny> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const { data: existing } = await supabase.from(table).select('submitted_by, photo_url, store_id, visit_date, end_date, start_time, end_time').eq('id', id).is('deleted_at', null).single()
  if (!existing) return { ok: false, error: 'Record not found.' }
  const { data: profile, error: profileError } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[]; status: string }>()
  // Owner decision 2026-10-06 (supervisor-inspection-writes): a supervisor who is
  // not also an SA may not edit, not even a row they filed. Keyed on
  // canOpenSoundoffInspection, never on "is a supervisor": every real SA also
  // carries `supervisor`. A failed profile read is "could not verify" (retryable),
  // never a permission denial; a missing row stays fail-closed.
  if (profileError) return UNVERIFIED
  const roles = activeRolesOf(profile)
  if (!canOpenSoundoffInspection(roles)) {
    return { ok: false, error: 'You do not have permission to edit this inspection.', reason: 'role' }
  }
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(roles)
  const row = existing as unknown as InspectionEditRow
  if (!isAdmin && user.id !== row.submitted_by) {
    return { ok: false, error: 'You do not have permission to edit this inspection.' }
  }
  const sectionGate = await requireSectionEdit('reports-sa')
  if (!sectionGate.ok) return sectionDeny(sectionGate)
  return { ok: true, row, isAdmin }
}

// ── DAR admin (submitDAR, amendDAR) ─────────────────────────────────────────
// Verbatim from admin/manhour/dar/[detachment_id]/[date]/actions.ts:40–42
// (identical in submitDAR/amendDAR). Admin authority is not detachment-scoped,
// so the two params are accepted only for call-shape symmetry with
// gateDarSupervisor — checkFilingGrammar's per-surface dispatch calls every
// gate the same way, and the admin save actions already have both values in
// hand to pass through.
export async function gateDarAdmin(_detachmentId: string, _date: string): Promise<Gate | Deny> {
  await requireAdmin()
  const gate = await requireSectionEdit('manhour')
  if (!gate.ok) return { ok: false, error: gate.error }
  return { ok: true }
}

// ── DAR supervisor (submitDarForDate) ───────────────────────────────────────
// requireSupervisorCoverageOrAdmin (lib/dar-scope.ts) already IS this exact
// check; this wrapper exists only so the name is uniform with its siblings
// and appears once in REAL_GATES rather than needing a per-call-site marker.
export async function gateDarSupervisor(
  detachmentId: string,
  workDate: string,
): Promise<Gate<{ access: DarScopeAccess }>> {
  const access = await requireSupervisorCoverageOrAdmin(detachmentId, workDate)
  return { ok: true, access }
}
