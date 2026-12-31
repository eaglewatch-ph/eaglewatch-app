// app/dashboard/admin/settings/admin-classifications/actions.ts
//
// Server actions for the Admin Classifications settings page.
//
// All mutations:
//   1. Require Super Admin OR Department Manager (requireSettingsEdit). Granting
//      or revoking the super_admin role is further gated to Super Admins only
//      via superAdminGrantBlocked in setUserAdminRoles.
//   2. Atomic UPDATE / single INSERT / single DELETE
//   3. Audit-log via AUDIT_ACTIONS.admin_rbac.*
//   4. Return discriminated result
//   5. Re-throw NEXT_REDIRECT errors so redirect() still works

'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { requireSettingsEdit } from '@/lib/admin-rbac/require'
import { ADMIN_CLASSIFICATIONS, type AdminClassification } from '@/lib/admin-rbac/sections'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import { listAdminUsers, listRestrictions, countSuperAdmins, type AdminUserRow, type RestrictionRow } from './queries'
import { nextOfficePosition } from '@/lib/training/office-staff-pure'
import {
  ADMIN_FAMILY_ROLES,
  mergeAdminRoles,
  normalizeClassifications,
  wouldLockOutSuperAdmin,
  removesActiveSuperAdmin,
  LAST_ACTIVE_SUPER_ADMIN_MESSAGE,
  reconcileAccessStatus,
  superAdminGrantBlocked,
  isDepartmentlessAdmin,
  DEPARTMENTLESS_ADMIN_MESSAGE,
} from './actions-pure'

const UNSAFE_LOGIN_GRANT_MESSAGE =
  "This login can't be activated safely: it was created by an email/password sign-up or its email was changed, so someone else may hold its password. In Manage Users run Delete — force re-submit on it, then Delete account, and have the person sign in with Google or a training invite."
// The check itself failed (lookup error, no Auth user, no email): nothing is known about the login, so it is neither called unsafe nor to be deleted.
const UNVERIFIED_LOGIN_GRANT_MESSAGE =
  "This login's sign-up origin could not be verified, so it was not activated. Nothing was changed: try again in a moment."
// A role save that would turn a non-active account's access back on (#3528). The result carries needsConfirmation: both editors answer it with
// their confirm dialog and resend with confirmActivation. The text is only the fallback for a caller that cannot ask.
const ACTIVATION_NOT_CONFIRMED_MESSAGE =
  "Saving these roles would turn this account's access back on, so it needs the admin's confirmation. Nothing was changed."

const VALID_CLASSIFICATIONS = new Set<string>(ADMIN_CLASSIFICATIONS)

export type PromotableUser = { id: string; fullName: string; email: string }

/**
 * Search profiles that are NOT yet admins, so the SuperAdmin can promote any
 * existing account (e.g. a freshly signed-up office-staff Google account) to
 * admin from the Classifications page. Accounts that already carry an
 * admin-family role are excluded — they already appear in the Users table.
 */
export async function searchPromotableUsers(query: string): Promise<PromotableUser[]> {
  await requireSettingsEdit()
  // Strip characters that would break the PostgREST `.or()` filter grammar.
  const q = query.trim().replace(/[,()*]/g, ' ').trim()
  if (q.length < 2) return []

  // The search names the address, so the whole query is read by the server, after requireSettingsEdit() above.
  const admin = createAdminClient()
  const like = `%${q}%`
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from('profiles')
    // profile-roles-ok: a search over other users' rows to pick one to promote; the caller's own gate is requireSectionEdit (kept on purpose, #2230)
    .select('id, full_name, email, roles')
    .or(`full_name.ilike.${like},email.ilike.${like}`)
    .order('full_name', { ascending: true, nullsFirst: false })
    .limit(20)
  if (error) return []

  return ((data ?? []) as Array<{
    id: string; full_name: string | null; email: string | null; roles: string[] | null
  }>)
    .filter((r) => !(r.roles ?? []).some((role) => ADMIN_FAMILY_ROLES.has(role)))
    .map((r) => ({ id: r.id, fullName: r.full_name ?? '—', email: r.email ?? '—' }))
}

export async function setUserAdminRoles(
  userId: string,
  args: {
    // Base admin tier (scoped by classifications). Optional — elevations imply
    // it. Omit + elevations false = strip all admin roles.
    admin?: boolean
    superAdmin: boolean
    departmentManager: boolean
    classifications: AdminClassification[]
    // The caller has shown the admin that this save turns a non-active account's access on and got their confirmation. Without it such a
    // save writes nothing (#3528). Irrelevant for an active account or a save that does not activate.
    confirmActivation?: boolean
  },
): Promise<{ ok: true } | { ok: false; error: string; needsConfirmation?: true }> {
  const caller = await requireSettingsEdit()
  const supabase = await createClient()

  // Validate + sort classifications (sort keeps audit-log diffs stable).
  const norm = normalizeClassifications(args.classifications)
  if (!norm.ok) return { ok: false, error: `Invalid classification: ${norm.invalid}` }
  const nextClassifications = norm.value

  // Read the current row so we can diff for audit + preserve roles outside our 3 toggles
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: before, error: readErr } = await (supabase as any)
    .from('profiles')
    .select('roles, admin_classifications, status')
    .eq('id', userId)
    .single()
  if (readErr || !before) return { ok: false, error: readErr?.message ?? 'User not found' }

  // Only a Super Admin can grant or revoke the Super Admin role. DMs may manage
  // admin / department_manager roles + classifications, but not super_admin.
  const wasSuperAdmin = ((before.roles as string[] | null) ?? []).includes('super_admin')
  if (superAdminGrantBlocked({
    callerIsSuperAdmin: caller.isSuperAdmin,
    wasSuperAdmin,
    nextSuperAdmin: args.superAdmin,
  })) {
    return { ok: false, error: 'Only a Super Admin can grant or revoke the Super Admin role.' }
  }

  const nextRoles = mergeAdminRoles((before.roles as string[] | null) ?? [], {
    admin: args.admin,
    superAdmin: args.superAdmin,
    departmentManager: args.departmentManager,
  })

  // Never leave a plain Admin with no department: that account can open and
  // edit no classified admin section. Refused before any write.
  if (isDepartmentlessAdmin(nextRoles, nextClassifications)) {
    return { ok: false, error: DEPARTMENTLESS_ADMIN_MESSAGE }
  }

  // Office staff have no guard code, so granting an admin role is their only
  // activation path — flip status to 'active' here (and back to 'pending' when
  // the last admin role is removed from a roleless account). Linked guards keep
  // their operational role and are left untouched. See reconcileAccessStatus.
  const nextStatus = reconcileAccessStatus(nextRoles, before.status as string | null)

  // Never silently: a deactivated / pending / rejected account regaining access needs the editor's confirmation. Refused before any write.
  if (nextStatus === 'active' && before.status !== 'active' && args.confirmActivation !== true) {
    return { ok: false, error: ACTIVATION_NOT_CONFIRMED_MESSAGE, needsConfirmation: true }
  }

  // Granting admin access to a login that is not yet active activates it, and the account link refuses a login a stranger may hold the password of
  // (a self sign-up, or an email changed through Auth: auth_login_is_self_signup, service role only). The grant must not be the way around that: an
  // office-staff claim never goes through the link. The marker is asked BY USER ID (auth_login_is_self_signup_by_id): profiles.email is not kept in
  // step with an Auth email change, and an address read first and asked second can change in between (the by-email marker then answers false).
  // A failed lookup, an unknown Auth user (NULL) or a non-boolean answer refuses (worded as "could not be verified", never as unsafe), like the
  // invite's mint step. Refused before any write.
  if (nextStatus === 'active' && before.status !== 'active') {
    const check = await createAdminClient().rpc('auth_login_is_self_signup_by_id', { p_uid: userId })
    if (check.error || typeof check.data !== 'boolean') {
      return { ok: false, error: UNVERIFIED_LOGIN_GRANT_MESSAGE }
    }
    if (check.data) return { ok: false, error: UNSAFE_LOGIN_GRANT_MESSAGE }
  }

  // Lock-out safety (twin of the database floor, #2119): refuse a change that leaves no ACTIVE Super Admin: the role dropped from the
  // last active one, or its status moved off 'active'. Any target, not only the caller. The count is fetched only when the target
  // really is an active Super Admin losing that state.
  const lockOutArgs = {
    targetRoles: before.roles as string[] | null,
    targetStatus: before.status as string | null,
    nextSuperAdmin: nextRoles.includes('super_admin'),
    nextStatus: nextStatus ?? (before.status as string | null),
  }
  if (removesActiveSuperAdmin(lockOutArgs)
    && wouldLockOutSuperAdmin({ ...lockOutArgs, activeSuperAdminCount: await countSuperAdmins() })) {
    return { ok: false, error: LAST_ACTIVE_SUPER_ADMIN_MESSAGE }
  }

  const patch: Record<string, unknown> = {
    roles: nextRoles,
    admin_classifications: nextClassifications,
    // One "Departments" concept: the admin's departments drive BOTH access
    // scoping (admin_classifications) AND notification routing (the registry's
    // class_manager targets read manager_classifications). Keep the two columns
    // in sync so there's a single list to manage — the separate "Manages" UI
    // was removed (2026-06-22). See lib/notifications/resolve-audience.ts.
    manager_classifications: nextClassifications,
  }
  if (nextStatus) patch.status = nextStatus

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: upErr } = await (supabase as any)
    .from('profiles')
    .update(patch)
    .eq('id', userId)
  // The database refuses to move a marker login to 'active' (trigger trg_profiles_activation_self_signup, SQLSTATE EWA01): the marker check above
  // and this write are two requests, so an Auth email change landing between them is caught here, atomically with the write (#3351 R4-B2). A blank
  // Auth email at that moment is EWA02 (#3361 R1-B2): the evidence is missing, so it gets the retry text, never the reset / permanent-delete advice.
  if (upErr?.code === 'EWA01' || upErr?.message === 'activation_self_signup_refused') return { ok: false, error: UNSAFE_LOGIN_GRANT_MESSAGE }
  if (upErr?.code === 'EWA02' || upErr?.message === 'activation_self_signup_unverified') return { ok: false, error: UNVERIFIED_LOGIN_GRANT_MESSAGE }
  if (upErr) return { ok: false, error: upErr.message }

  // Keep the office employee record's job title in step with the tier just
  // granted. buildOfficeStaffInsert mints `position` from the roles at INSERT
  // time only, so without this a Department Manager promoted to Super Admin
  // still read "Department Manager" on their 201 file and in the training
  // cohort. nextOfficePosition returns null for every row we must not touch
  // (hand-set titles, the perf fixture, an account losing its last admin role).
  //
  // Best-effort by design: a failed re-title must not fail the role change the
  // admin actually asked for, so the error is logged and carried into the audit
  // row rather than returned. Scoped to employee_type='office' — a linked guard
  // who is also an admin keeps their roster title.
  let retitled: string | null = null
  let retitleError: string | null = null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: officeEmp } = await (supabase as any)
    .from('employees')
    .select('id, position')
    .eq('user_id', userId)
    .eq('employee_type', 'office')
    .maybeSingle()
  if (officeEmp) {
    const wanted = nextOfficePosition((officeEmp as { position: string | null }).position, nextRoles)
    if (wanted) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: posErr } = await (supabase as any)
        .from('employees')
        .update({ position: wanted })
        .eq('id', (officeEmp as { id: string }).id)
      if (posErr) {
        retitleError = posErr.message
        console.error('[setUserAdminRoles] office position re-sync failed', { error: posErr })
      } else {
        retitled = wanted
      }
    }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.admin_rbac.user_roles_updated,
    resourceType: 'profiles',
    resourceId: userId,
    metadata: {
      before: { roles: before.roles, classifications: before.admin_classifications, status: before.status },
      after:  { roles: nextRoles, classifications: nextClassifications, status: nextStatus ?? before.status },
      ...(retitled ? { office_position: retitled } : {}),
      ...(retitleError ? { office_position_error: retitleError } : {}),
    },
  })

  revalidatePath('/dashboard/admin/settings/admin-classifications')
  // This action is now also invoked from the Manage Users modal (granting admin
  // access to office staff), so refresh that page too — the account changes
  // buckets (e.g. Unlinked → Admin) and its roles/classifications update.
  revalidatePath('/dashboard/admin/users')
  return { ok: true }
}

export type RestrictionChange = {
  classification: AdminClassification
  sectionKey: string
  /** 'all' = whole-section deny. 'read' / 'write' = per-action. */
  action: 'all' | 'read' | 'write'
  /** true = upsert the restriction row; false = delete it. */
  restricted: boolean
}

/**
 * Applies many cell-toggles in one shot and writes ONE consolidated audit
 * row instead of N. The matrix UI debounces clicks and sends them here so
 * a long admin-clicks-through-the-matrix session doesn't flood the audit
 * log.
 *
 * Empty change list is a no-op (no DB writes, no audit row).
 */
export async function applyRestrictionBatch(
  changes: RestrictionChange[],
): Promise<{ ok: true; applied: number } | { ok: false; error: string }> {
  await requireSettingsEdit()
  if (changes.length === 0) return { ok: true, applied: 0 }

  for (const c of changes) {
    if (!VALID_CLASSIFICATIONS.has(c.classification)) {
      return { ok: false, error: `Invalid classification: ${c.classification}` }
    }
    if (c.action !== 'all' && c.action !== 'read' && c.action !== 'write') {
      return { ok: false, error: `Invalid action: ${c.action}` }
    }
  }

  const supabase = await createClient()
  const toAdd = changes.filter((c) => c.restricted)
  const toRemove = changes.filter((c) => !c.restricted)

  if (toAdd.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('admin_section_restrictions')
      .upsert(
        toAdd.map((c) => ({
          classification:    c.classification,
          section_key:       c.sectionKey,
          restricted_action: c.action,
        })),
        { onConflict: 'classification,section_key,restricted_action' },
      )
    if (error) return { ok: false, error: error.message }
  }

  // Supabase's .delete() doesn't take a composite-key list directly; loop
  // over the removals. Still ONE audit event for the whole batch.
  for (const c of toRemove) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('admin_section_restrictions')
      .delete()
      .eq('classification', c.classification)
      .eq('section_key', c.sectionKey)
      .eq('restricted_action', c.action)
    if (error) return { ok: false, error: error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.admin_rbac.restriction_batch,
    resourceType: 'admin_section_restrictions',
    metadata: {
      added:   toAdd.map((c) => `${c.classification}:${c.sectionKey}:${c.action}`),
      removed: toRemove.map((c) => `${c.classification}:${c.sectionKey}:${c.action}`),
      count:   changes.length,
    },
  })

  revalidatePath('/dashboard/admin/settings/admin-classifications')
  return { ok: true, applied: changes.length }
}

/**
 * On-demand loader for the inline Access Control settings tab. Returns the admin
 * users + restriction matrix plus the caller's edit flags, so the embedded
 * (client) UsersTab/PermissionsMatrix render with the correct read-only state.
 * Viewing is admin-wide (matches the page's requireAdmin view gate); editing is
 * gated by canEdit / callerIsSuperAdmin downstream.
 */
export async function loadAccessControlData(): Promise<
  | { ok: true; users: AdminUserRow[]; restrictions: RestrictionRow[]; canEdit: boolean; callerIsSuperAdmin: boolean }
  | { ok: false; error: string }
> {
  const access = await getAdminAccess()
  // View gate must match the standalone page's requireAdmin() → isAdminRole():
  // any admin tier (plain admin / department_manager / super_admin) may VIEW.
  // getAdminAccess() returns non-null for ANY authenticated session, so a bare
  // !access check would expose the admin user list + matrix to guards/SAs.
  if (!access || !(access.isAdmin || access.isSuperAdmin || access.isDepartmentManager)) {
    return { ok: false, error: 'Not authorized' }
  }
  try {
    const [users, restrictions] = await Promise.all([listAdminUsers(), listRestrictions()])
    return {
      ok: true,
      users,
      restrictions,
      canEdit: canEditSettings(access),
      callerIsSuperAdmin: !!access.isSuperAdmin,
    }
  } catch {
    return { ok: false, error: 'Failed to load access control data' }
  }
}
