// lib/employees/reclassify.ts
'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin, requireUser, requireUserEditPermission } from '@/lib/auth'
import { gate as rateLimitGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { getAdminAccess, canViewSection, canEditSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { sectionKeyForPath } from '@/lib/admin-rbac/sections'
import { isSystemActor } from '@/lib/system-actor'
import { resolveAuditContext } from '@/lib/audit-log'
import { todayPHT } from '@/lib/datetime/pht'
import { supervisorResultText } from './supervisor-results'
import {
  planPromotion, planDemotion, planReclassification, reasonRequired,
  mapReclassifyError, isReclassifyUncertain, reclassifyErrorToken, RECLASSIFY_FAILED_MESSAGE, RECLASSIFY_UNCONFIRMED_MESSAGE,
  type RECLASSIFY_RPC_ARG_KEYS,
  type PromotionPosition, type ReclassifyDecision, type ReclassifyDirection, type SkipReason,
} from './reclassify-pure'

const SUPERVISORS_PATH = '/dashboard/admin/human-resources/supervisors'
const USERS_PATH = '/dashboard/admin/users'
const EMPLOYEES_PATH = '/dashboard/admin/human-resources/employees'

export interface SupervisorAssignmentLite {
  detachment_id: string
  detachment_name: string | null
  position: string | null
}

/** For the role-change confirm dialogs: which detachments will lose this person as a
 *  supervisor. Read-only, so it takes the VIEW axis (canViewSection) rather
 *  than requireSectionEdit: a read-only admin may legitimately open the dialog,
 *  and requireSectionEdit would neither admit them nor — since it returns
 *  { ok: true } for every non-admin — keep a plain guard out. Same shape as the
 *  sibling reader getRehireFlagForGuard (guard-movement/actions.ts): plain
 *  getAdminAccess + canViewSection, degrading to empty rather than throwing,
 *  because the dialog is advisory and must not break the demote form. */
export async function getSupervisorAssignmentsForEmployee(
  employeeId: string,
): Promise<SupervisorAssignmentLite[]> {
  const access = await getAdminAccess()
  // Two callers: the Change role / demote dialogs (human-resources) and the Promote guard modal (clients edit implies view).
  if (!canViewSection(access, 'human-resources') && !canViewSection(access, 'clients')) return []
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id, position, detachments!detachment_id(name)')
    .eq('employee_id', employeeId)
  return ((data ?? []) as any[]).map((r) => ({
    detachment_id: r.detachment_id,
    detachment_name: r.detachments?.name ?? null,
    position: r.position ?? null,
  }))
}


/** One login account the role change looked at. */
export interface RoleChangeAccount {
  accountId: string
  email: string | null
  status: 'updated' | 'skipped'
  reason?: SkipReason | string
  before?: string[]
  after?: string[]
}

export interface RoleChangeData {
  fromType: string
  toType: string
  direction: ReclassifyDirection
  position: string | null
  slotsRemoved: Array<{ detachmentId: string; position: string | null }>
  slotAdded: { detachmentId: string; position: string | null } | null
  /** False when the caller left "Also update their login access" off. */
  loginAccessRequested: boolean
  accounts: RoleChangeAccount[]
}

/** `p_expected` for save_supervisor_assignment, the second step of a promotion: the person as the promotion left them.
 *  `assigned: false` = not on the site's list yet (a Security Assistant), so the second step adds them. */
export type PromotedExpected =
  | {
      assigned: true
      position: string | null
      shift: string | null
      promotion_order_label: string | null
      position_since: string | null
      supervisor_since: string | null
    }
  | { assigned: false; supervisor_since: string | null }

/** `expected` is null when there is no detachment, or "Supervisor since" could not be read. */
export type PromoteResult =
  | { ok: true; data: RoleChangeData & { expected: PromotedExpected | null } }
  | { error: string; uncertain?: true }

// `uncertain: true` = the failure may follow a COMMITTED change (the connection died, house rule S): the text does not claim
// "nothing was changed" and the caller repaints once. A failure without it is a DEFINITE refusal.
export type RoleChangeResult = { ok: true; data: RoleChangeData } | { error: string; uncertain?: true }

export interface ChangeEmployeeRoleInput {
  employeeId: string
  toType: 'guard' | 'supervisor' | 'sa'
  reason?: string | null
  /** Optional additive roster slot (supervisor / sa targets). */
  detachmentId?: string | null
  /** Slot title: a chain-of-command title for supervisors; forced for sa. */
  slotPosition?: string | null
  /** Default on at the dialog: also move the linked login accounts' roles. */
  updateLoginAccess: boolean
}

const SLOT_NEEDS_CLIENTS_MESSAGE =
  "Adding someone to a detachment needs edit access to Clients. Change the role without a detachment, then add the slot from the detachment's Supervisors tab."

function isRedirectError(e: unknown): boolean {
  return (e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT') ?? false
}

type RpcSkipped = { account_id: string; reason: string }
type RpcRole = { account_id: string; before: string[] | null; after: string[] | null }
type RpcSlot = { detachment_id: string; position: string | null }
interface RpcResult {
  from_type: string
  to_type: string
  direction: ReclassifyDirection
  position: string | null
  slots_removed: RpcSlot[] | null
  slot_added: RpcSlot | null
  roles: RpcRole[] | null
  skipped_accounts: RpcSkipped[] | null
}

/** True unless the profiles row is positively absent; a failed read keeps the conservative 'protected_account' reason. */
async function profileExists(id: string): Promise<boolean> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).from('profiles').select('id').eq('id', id).maybeSingle()
  return error ? true : data !== null
}

/**
 * Which linked accounts may have their login roles changed by THIS caller.
 * Re-derived server-side from the employee row: ids the client sends are never
 * trusted. Per account it applies requireUserEditPermission's rules (system
 * actor / admin accounts are Super-Admin-only), plus F9: the caller must also
 * hold edit on the section that owns Manage Users, since this is the same write.
 */
async function eligibleLoginAccounts(
  candidateIds: string[],
  access: AdminAccess,
): Promise<{ allowed: string[]; skipped: RpcSkipped[] }> {
  const allowed: string[] = []
  const skipped: RpcSkipped[] = []
  // sectionKeyForPath is null when no section owns the Manage Users page (it
  // sits under the admin layout only): then requireUserEditPermission below is
  // the whole gate, exactly as for the page's own actions.
  const usersSection = sectionKeyForPath(USERS_PATH)
  const usersEditOk = usersSection === null || canEditSection(access, usersSection)
  for (const id of candidateIds) {
    if (isSystemActor(id)) { skipped.push({ account_id: id, reason: 'system_account' }); continue }
    if (!usersEditOk) { skipped.push({ account_id: id, reason: 'no_users_permission' }); continue }
    try {
      await requireUserEditPermission(id)
      allowed.push(id)
    } catch (e) {
      if (isRedirectError(e)) throw e
      // requireUserEditPermission throws for an admin account AND for a linked id with no profile row; the reason is
      // user-facing text and audit data, so tell them apart (the RPC's own 'no_profile' reason).
      skipped.push({ account_id: id, reason: (await profileExists(id)) ? 'protected_account' : 'no_profile' })
    }
  }
  return { allowed, skipped }
}

/**
 * The ONE internal core behind changeEmployeeRole, promoteGuardToSupervisor and
 * demoteSupervisorToGuard. NOT exported (a 'use server' module exports only
 * actions, and every export must authorize): each entry point runs its own role +
 * section gate first and hands over the AdminAccess it got.
 *
 * Writes go through the reclassify_employee RPC (one transaction: slots, type,
 * position, history, login roles, AND the audit_log rows from `p_audit`), called
 * with the service-role client — EXECUTE is service_role-only — after the gates above.
 */
async function reclassifyCore(args: {
  employeeId: string
  toType: string
  reason?: string | null
  detachmentId?: string | null
  slotPosition?: string | null
  contextDetachmentId?: string | null
  updateLoginAccess: boolean
  access: AdminAccess
  revalidateProfile: boolean
  /** Narrows what the entry accepts (promote: guards only; demote: supervisors / SAs only). */
  plan?: (currentType: string) => ReclassifyDecision
}): Promise<RoleChangeResult> {
  // Tight dedicated cap: a reclassification leaves permanent history, slots and
  // login-role changes behind.
  const caller = await requireUser()
  const rlRes = await rateLimitGate('employee_reclassify', `user:${caller.id}`, {
    userId: caller.id, resourceType: 'employees', resourceId: args.employeeId,
  })
  if (!rlRes.allowed) return { error: rateLimitError(rlRes, 'employee_reclassify').message }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp, error: empErr } = await (supabase as any)
    .from('employees')
    .select('id, employee_type, user_id, linked_user_ids')
    .eq('id', args.employeeId)
    .maybeSingle()
  if (empErr) {
    console.error('[reclassify] employee read failed', { employeeId: args.employeeId, code: empErr.code })
    return { error: RECLASSIFY_FAILED_MESSAGE }
  }
  if (!emp) return { error: 'Employee not found.' }

  const decision = (args.plan ?? ((t: string) => planReclassification(t, args.toType)))(emp.employee_type)
  if (!decision.ok) return { error: decision.error! }
  const fromType = emp.employee_type as string
  const reason = args.reason?.trim() || null
  if (reasonRequired(decision.direction!) && !reason) {
    return { error: 'Give a reason for this change.' }
  }

  // Login accounts, re-read from the row just fetched (never from the client).
  const candidateIds = Array.from(new Set<string>([
    ...(emp.user_id ? [emp.user_id as string] : []),
    ...(((emp.linked_user_ids as string[] | null) ?? [])),
  ]))
  let updateIds: string[] = []
  let appSkipped: RpcSkipped[] = []
  if (args.updateLoginAccess && candidateIds.length > 0) {
    const resolved = await eligibleLoginAccounts(candidateIds, args.access)
    updateIds = resolved.allowed
    appSkipped = resolved.skipped
  }

  // The RPC may have committed. Its audit rows commit in the same transaction (p_audit), so nothing is owed here beyond
  // repainting what it would have touched.
  const unconfirmed = (message: string): { error: string; uncertain: true } => {
    const paths = new Set<string>([SUPERVISORS_PATH])
    if (args.revalidateProfile) paths.add(`${EMPLOYEES_PATH}/${args.employeeId}`)
    if (updateIds.length > 0) paths.add(USERS_PATH)
    for (const id of [args.detachmentId, args.contextDetachmentId]) if (id) paths.add(`/dashboard/admin/clients/detachments/${id}`)
    try { for (const p of paths) revalidatePath(p) } catch { /* best effort on an error path */ }
    return { error: message, uncertain: true }
  }

  // The audit rows are written by the RPC itself (same transaction), so the actor is resolved here, BEFORE the call. A failed
  // session read resolves to 'anonymous' even for an authorized admin; the RPC refuses that role, so refuse it here first
  // (definite: nothing was written, retriable) rather than send a call that cannot succeed or record a wrong actor.
  const { actor, ip, userAgent } = await resolveAuditContext()
  const actorRole = actor.role ?? 'system'
  if (actorRole === 'anonymous' || actorRole === 'system' || actor.id !== caller.id) {
    console.error('[reclassify] audit actor unresolved', { employeeId: args.employeeId })
    return { error: RECLASSIFY_FAILED_MESSAGE }
  }
  const audit = {
    actor_email: actor.email ?? null,
    actor_role: actorRole,
    ip,
    user_agent: userAgent,
    login_update_requested: args.updateLoginAccess,
    app_skipped_accounts: appSkipped.map((k) => ({ account_id: k.account_id, reason: k.reason })),
  }
  // Every key of the 10-arg overload, null never undefined (JSON drops undefined and PostgREST answers PGRST202 for a missing
  // name). The key list is RECLASSIFY_RPC_ARG_KEYS, checked against the migration by a unit test.
  const rpcArgs: Record<(typeof RECLASSIFY_RPC_ARG_KEYS)[number], unknown> = {
    p_employee_id: args.employeeId,
    p_expected_type: fromType,
    p_to_type: args.toType,
    p_reason: reason,
    p_changed_by: caller.id,
    p_update_login_account_ids: updateIds,
    p_detachment_id: args.detachmentId ?? null,
    p_slot_position: args.slotPosition ?? null,
    p_context_detachment_id: args.contextDetachmentId ?? null,
    p_audit: audit,
  }

  const admin = createAdminClient()
  let rpc: RpcResult
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error, status } = await (admin as any).rpc('reclassify_employee', rpcArgs)
    if (error) {
      console.error('[reclassify] rpc failed', { employeeId: args.employeeId, code: error.code, kind: reclassifyErrorToken(error) })
      const message = mapReclassifyError(error, status)
      if (isReclassifyUncertain(error, status)) return unconfirmed(message)
      return { error: message }
    }
    rpc = data as RpcResult
  } catch (e) {
    if (isRedirectError(e)) throw e
    console.error('[reclassify] rpc threw', { employeeId: args.employeeId, error: e })
    return unconfirmed(RECLASSIFY_UNCONFIRMED_MESSAGE)
  }

  // Emails for the result panel; best effort, the change (and its audit rows) already committed.
  const emailById = new Map<string, string | null>()
  if (candidateIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: profs } = await (supabase as any).from('profiles').select('id, email').in('id', candidateIds)
    for (const p of ((profs ?? []) as Array<{ id: string; email: string | null }>)) emailById.set(p.id, p.email)
  }

  const roles = rpc.roles ?? []
  const skipped = [...appSkipped, ...(rpc.skipped_accounts ?? [])]
  const slotsRemoved = (rpc.slots_removed ?? []).map((r) => ({ detachmentId: r.detachment_id, position: r.position }))
  const slotAdded = rpc.slot_added
    ? { detachmentId: rpc.slot_added.detachment_id, position: rpc.slot_added.position }
    : null

  const accounts: RoleChangeAccount[] = [
    ...roles.map((r) => ({
      accountId: r.account_id, email: emailById.get(r.account_id) ?? null, status: 'updated' as const,
      before: r.before ?? [], after: r.after ?? [],
    })),
    ...skipped.map((k) => ({
      accountId: k.account_id, email: emailById.get(k.account_id) ?? null, status: 'skipped' as const, reason: k.reason,
    })),
  ]

  // Revalidate once, at the end, for everything the change touched (h21).
  const paths = new Set<string>([SUPERVISORS_PATH])
  if (args.revalidateProfile) paths.add(`${EMPLOYEES_PATH}/${args.employeeId}`)
  if (roles.length > 0) paths.add(USERS_PATH)
  const detachmentIds = new Set<string>([
    ...slotsRemoved.map((r) => r.detachmentId),
    ...(slotAdded ? [slotAdded.detachmentId] : []),
    ...(args.detachmentId ? [args.detachmentId] : []),
    ...(args.contextDetachmentId ? [args.contextDetachmentId] : []),
  ])
  for (const id of detachmentIds) paths.add(`/dashboard/admin/clients/detachments/${id}`)
  for (const path of paths) revalidatePath(path)

  return {
    ok: true,
    data: {
      fromType: rpc.from_type, toType: rpc.to_type, direction: rpc.direction, position: rpc.position,
      slotsRemoved, slotAdded, loginAccessRequested: args.updateLoginAccess, accounts,
    },
  }
}

/** Profile "Change role": any move between guard, supervisor and Security
 *  Assistant. Gated like the profile itself — 'human-resources' — because the
 *  classification axis keys on the section of the CALLING PAGE. */
export async function changeEmployeeRole(input: ChangeEmployeeRoleInput): Promise<RoleChangeResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  // A requested slot is an additive detachment_supervisors write, which is gated on
  // 'clients' everywhere else (promoteGuardToSupervisor above; the Supervisors tab).
  // Pair the two gates (h13) so an HR-only editor cannot add to a roster from here.
  // Slot REMOVAL on a role change stays under 'human-resources'.
  if (input.detachmentId) {
    const clientsGate = await requireSectionEdit('clients')
    if (!clientsGate.ok) return { error: SLOT_NEEDS_CLIENTS_MESSAGE }
  }
  return reclassifyCore({
    employeeId: input.employeeId,
    toType: input.toType,
    reason: input.reason,
    detachmentId: input.detachmentId,
    slotPosition: input.slotPosition,
    updateLoginAccess: input.updateLoginAccess,
    access: gate.access,
    revalidateProfile: true,
  })
}

export async function promoteGuardToSupervisor(input: {
  employeeId: string
  position: PromotionPosition
  reason?: string | null
  detachmentId?: string | null
  /** Also move the linked login accounts to the new role (PromoteGuardModal checkbox). */
  updateLoginAccess?: boolean
}): Promise<PromoteResult> {
  // requireSectionEdit alone is NOT a sufficient gate: it returns ok for any
  // non-admin (its doc: "the action's own role-check is what authorizes them").
  // requireAdmin() is that role-check — match the sibling updateDetachment.
  //
  // The section key is 'clients', not 'human-resources', and that is deliberate
  // even though changeEmployeeRole and demoteSupervisorToGuard use
  // 'human-resources'. The classification axis keys on the SECTION THE CALLING
  // PAGE LIVES UNDER, not on the table being written: promote is invoked from the
  // detachment Supervisors tab
  // (/dashboard/admin/clients/detachments/[id]/supervisors-tab), which
  // sectionKeyForPath resolves to 'clients'. Demote and the assignments reader
  // are invoked from the employee profile (/dashboard/admin/human-resources/
  // employees/[id]) → 'human-resources'. Gating promote on 'human-resources'
  // would lock out an admin who is allowed to run the Supervisors tab. Same
  // split as supervisors-tab/mutations.ts, which also writes detachment_supervisors
  // under 'clients'.
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  // A supervisor's slot is written with the promotion, so both commit together. A Security Assistant gets the detachment as
  // history context only: a slot written by the role change does not join the SA's store group, the tab's save does.
  const targetType = input.position === 'Security Assistant' ? 'sa' : 'supervisor'
  const slot = targetType === 'supervisor' && input.detachmentId ? input.detachmentId : null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any
  // The save that adds a Security Assistant refuses a second one at a site only after the role change has committed, so ask
  // first, by that save's own test.
  if (targetType === 'sa' && input.detachmentId) {
    const listed = await supabase.from('detachment_supervisors').select('position, employees!employee_id(employee_type)')
      .eq('detachment_id', input.detachmentId).neq('employee_id', input.employeeId)
    if (listed.error) {
      console.error('[reclassify] site list read failed', { employeeId: input.employeeId, code: listed.error.code })
      return { error: RECLASSIFY_FAILED_MESSAGE }
    }
    const rows = (listed.data ?? []) as { position: string | null; employees: { employee_type: string | null } | null }[]
    if (rows.some((r) => r.position === 'Security Assistant' || r.employees?.employee_type === 'sa')) {
      return { error: supervisorResultText('save_supervisor_assignment', 'sa_taken')! }
    }
  }
  // "Supervisor since" is read before the promotion, which never writes it.
  const profile = input.detachmentId
    ? await supabase.from('supervisor_profiles').select('start_date').eq('employee_id', input.employeeId).maybeSingle()
    : null
  if (profile?.error) console.error('[reclassify] supervisor since read failed', { employeeId: input.employeeId, code: profile.error.code })
  const res = await reclassifyCore({
    employeeId: input.employeeId,
    toType: targetType,
    reason: input.reason,
    detachmentId: slot,
    slotPosition: targetType === 'supervisor' ? input.position : null,
    contextDetachmentId: slot ? null : (input.detachmentId ?? null),
    updateLoginAccess: input.updateLoginAccess ?? false,
    access: gate.access,
    revalidateProfile: false,
    // This entry only promotes a guard; anything else is refused with the old text.
    plan: (t) => planPromotion(t, targetType),
  })
  if ('error' in res) return res
  // The rest is what reclassify_employee just wrote (every old slot deleted, a supervisor's new one inserted with no shift or
  // wording). It is not read back: a later read could pick up another editor's change, which the second step would then overwrite.
  let expected: PromotedExpected | null = null
  if (profile && !profile.error) {
    const supervisor_since: string | null = profile.data?.start_date ?? null
    expected = slot
      ? { assigned: true, position: input.position, shift: null, promotion_order_label: null, position_since: todayPHT(), supervisor_since }
      : { assigned: false, supervisor_since }
  }
  return { ok: true, data: { ...res.data, expected } }
}

export async function demoteSupervisorToGuard(input: {
  employeeId: string
  reason?: string | null
  updateLoginAccess?: boolean
}): Promise<RoleChangeResult> {
  // 'human-resources' (not 'clients' like promote above) because demote is
  // invoked from the employee profile page — see the note on promoteGuardToSupervisor.
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  return reclassifyCore({
    employeeId: input.employeeId,
    toType: 'guard',
    reason: input.reason,
    updateLoginAccess: input.updateLoginAccess ?? false,
    access: gate.access,
    revalidateProfile: true,
    plan: planDemotion,
  })
}
