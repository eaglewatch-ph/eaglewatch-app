// app/dashboard/admin/settings/admin-classifications/actions-pure.ts
//
// Pure helpers extracted from actions.ts so they're unit-testable without
// mocking Supabase. The server action body wires these to the DB,
// audit-log, and revalidatePath; everything else lives here.

import { ADMIN_CLASSIFICATIONS } from '@/lib/admin-rbac/sections'
import { OPERATIONAL_ROLE_VALUES } from '@/types/auth'

/** The three role values managed by the admin-classifications UI. Any other
 *  values in profile.roles (supervisor / sa / guard) are preserved untouched. */
export const ADMIN_FAMILY_ROLES: ReadonlySet<string> = new Set([
  'admin', 'super_admin', 'department_manager',
])

// Roles (beyond the admin family) that grant an account usable portal access, so
// holding one keeps the account active. Mirrors OPERATIONAL_ROLE_VALUES plus the
// now-dormant `discipline_officer` — retired from the assignable Roles list but
// still fully functional if a legacy account carries it (its DO portal/role-home
// stay live), so it must keep such an account active just as it did before its
// retirement.
const OPERATIONAL_ROLES: ReadonlySet<string> = new Set<string>([
  ...OPERATIONAL_ROLE_VALUES,
  'discipline_officer',
])

const VALID_CLASSIFICATIONS: ReadonlySet<string> = new Set<string>(ADMIN_CLASSIFICATIONS)

/**
 * Decide whether a role change should also flip the account's access `status`.
 *
 * Office staff (accountants, HR, owners' assistants) have no entry in the guard
 * roster, so the only other way to activate an account — linking it to an
 * `employees` row by guard code — is unavailable to them. Granting an admin
 * role is therefore their activation path: it must set `status='active'` so they
 * can actually reach the dashboard (middleware gates `/dashboard` on
 * `status==='active'`, and already skips the guard-only accessibility/training
 * gates for admins).
 *
 * The inverse: stripping every admin role from an account that has no
 * operational role (supervisor/sa/guard/discipline_officer) leaves it with no
 * usable access, so an *active* such account returns to `pending`. We never
 * touch a still-usable linked guard (it keeps its operational role → stays
 * active), and never disturb an already-`pending`/`inactive` account.
 *
 * Returns the next status, or `null` when no change is warranted (so the caller
 * can skip a needless write).
 */
export function reconcileAccessStatus(
  nextRoles: readonly string[],
  currentStatus: string | null | undefined,
): 'active' | 'pending' | null {
  const hasAdminFamily = nextRoles.some((r) => ADMIN_FAMILY_ROLES.has(r))
  if (hasAdminFamily) return currentStatus === 'active' ? null : 'active'

  const hasOperational = nextRoles.some((r) => OPERATIONAL_ROLES.has(r))
  if (hasOperational) return null

  // No admin, no operational role → nothing this account can do. Send active
  // accounts back to pending; leave pending/inactive accounts as they are.
  return currentStatus === 'active' ? 'pending' : null
}

/**
 * Compute the next `profiles.roles` array given the current value + the
 * admin-family toggles. Non-admin-family roles (supervisor / sa / guard /
 * discipline_officer) survive verbatim and stay in their original order.
 *
 * Three tiers, all carrying the base `admin` bit (which the legacy RLS policies in
 * docs/rls/admin-tier-baseline.json require — admin-tier rewrite: they move to
 * is_admin_tier(). Do NOT drop the auto-inject until the admin-tier retirement
 * project, R3, docs/rls/README.md; the profiles_elevated_implies_admin CHECK
 * refuses an elevated profile without it):
 *  - admin (alone)        → scoped admin; access limited by admin_classifications
 *  - department_manager   → admin for all departments (bypasses classifications)
 *  - super_admin          → full control incl. RBAC settings
 *
 * `args.admin` defaults to true when an elevation is set, so callers can pass
 * just the elevation. Passing all three false strips every admin-family role.
 */
export function mergeAdminRoles(
  currentRoles: readonly string[],
  args: { admin?: boolean; superAdmin: boolean; departmentManager: boolean },
): string[] {
  const otherRoles = currentRoles.filter((r) => !ADMIN_FAMILY_ROLES.has(r))
  const next = [...otherRoles]
  if (args.superAdmin)        next.push('super_admin')
  if (args.departmentManager) next.push('department_manager')
  // 'admin' is the base bit present for EVERY admin tier (RLS compat). It's set
  // when the account is a plain admin OR carries any elevation.
  if (args.admin || args.superAdmin || args.departmentManager) next.push('admin')
  return next
}

/**
 * Validate and normalize the admin_classifications field. Returns the
 * sorted list when every entry is in the canonical 6-value set, or an
 * error result naming the first bad entry.
 *
 * Sorting keeps audit-log before/after diffs stable when the user toggles
 * the same checkboxes in a different order.
 */
export type NormalizeClassResult =
  | { ok: true; value: string[] }
  | { ok: false; invalid: string }

export function normalizeClassifications(
  input: readonly string[],
): NormalizeClassResult {
  for (const c of input) {
    if (!VALID_CLASSIFICATIONS.has(c)) return { ok: false, invalid: c }
  }
  return { ok: true, value: [...input].sort() }
}

/** Shown whenever a change would leave no ACTIVE Super Admin (matches the database floor, issue #2119). */
export const LAST_ACTIVE_SUPER_ADMIN_MESSAGE =
  "You can't remove, deactivate or demote the last active Super Admin. Make another active user a Super Admin first."

/**
 * Does this change take an ACTIVE Super Admin out of that state? Only an account that is a super_admin AND active counts as one (an
 * inactive or pending Super Admin passes no database gate), and it stops being one when the role is dropped OR its status moves off
 * 'active' (deactivated, set back to pending). `nextStatus` is the status AFTER the change (the current one when it is not touched).
 */
export function removesActiveSuperAdmin(args: {
  targetRoles: readonly string[] | null | undefined
  targetStatus: string | null | undefined
  nextSuperAdmin: boolean
  nextStatus: string | null | undefined
}): boolean {
  const isActiveSuperAdmin = (args.targetRoles ?? []).includes('super_admin') && args.targetStatus === 'active'
  if (!isActiveSuperAdmin) return false
  return !args.nextSuperAdmin || args.nextStatus !== 'active'
}

/**
 * Lock-out precondition, the app-side twin of the database floor (trg_super_admin_floor): refuse a change that would leave zero ACTIVE
 * Super Admins. `activeSuperAdminCount` counts every active super_admin INCLUDING the target (see countSuperAdmins). Applies to any
 * target, not only the caller: another admin deactivating the last active Super Admin locks the tier out just the same.
 */
export function wouldLockOutSuperAdmin(args: {
  targetRoles: readonly string[] | null | undefined
  targetStatus: string | null | undefined
  nextSuperAdmin: boolean
  nextStatus: string | null | undefined
  activeSuperAdminCount: number
}): boolean {
  if (!removesActiveSuperAdmin(args)) return false
  return args.activeSuperAdminCount <= 1
}

/**
 * Per-cell matrix diff for the RBAC v2 two-checkbox model.
 *
 * `existing` is the set of action rows currently on the DB for one
 * (classification, section) cell. The UI shows two checkboxes — Read and
 * Write — each "checked" meaning "allowed."
 *
 * `target` is what the checkboxes should be after the toggle.
 *
 * Returns the list of action-axis restriction changes needed to bring the
 * cell from `existing` to `target`. We deliberately NEVER produce an
 * 'all' restriction from the UI — only specific 'read' / 'write' rows.
 * If the cell currently has an 'all' row (legacy data), it's deleted and
 * the desired specific rows are inserted in its place.
 */
export type CellAction = 'all' | 'read' | 'write'
export type CellTarget = { read: boolean; write: boolean }
export type CellDiffChange = { action: CellAction; restricted: boolean }

export function diffCellChanges(
  existing: ReadonlySet<CellAction>,
  target: CellTarget,
): CellDiffChange[] {
  // Desired specific-action rows after the change.
  const desired = new Set<CellAction>()
  if (!target.read)  desired.add('read')
  if (!target.write) desired.add('write')

  const changes: CellDiffChange[] = []

  // Add what's desired but missing (skip 'all'; UI never creates it).
  for (const action of desired) {
    if (!existing.has(action)) changes.push({ action, restricted: true })
  }
  // Remove anything in `existing` that isn't desired, including any legacy 'all'.
  for (const action of existing) {
    if (action === 'all' || !desired.has(action)) {
      changes.push({ action, restricted: false })
    }
  }
  return changes
}

/**
 * Only a Super Admin may CHANGE a user's super_admin role (grant or revoke).
 * Department Managers can manage admin / department_manager roles and
 * classifications, but must not be able to promote anyone (including
 * themselves) to Super Admin. Returns true when the change must be blocked.
 *
 * A no-op (super_admin unchanged) is always allowed, so a DM editing other
 * roles on a Super Admin's row isn't blocked.
 */
export function superAdminGrantBlocked(args: {
  callerIsSuperAdmin: boolean
  wasSuperAdmin: boolean
  nextSuperAdmin: boolean
}): boolean {
  if (args.callerIsSuperAdmin) return false
  return args.nextSuperAdmin !== args.wasSuperAdmin
}

/**
 * A plain Admin is scoped by departments: canViewSection / canEditSection
 * loop over admin_classifications, so with none they return false for every
 * classified section and the account is silently view-only everywhere (three
 * such accounts were found on prod, 2026-09-24). Department Managers and
 * Super Admins bypass the classification check and need none.
 *
 * Used by setUserAdminRoles to refuse the state, by both admin-access editors
 * to warn before Save, and by both admin lists to flag accounts already in it.
 */
export function isDepartmentlessAdmin(
  roles: readonly string[],
  classifications: readonly string[] | null | undefined,
): boolean {
  // admin-literal-ok: the departmentless-admin test reads the admin role bit itself (owner ruling 2026-10-08, group F)
  if (!roles.includes('admin')) return false
  if (roles.includes('super_admin') || roles.includes('department_manager')) return false
  return (classifications ?? []).length === 0
}

export const DEPARTMENTLESS_ADMIN_MESSAGE =
  'Pick at least one department. A plain Admin with no department can’t open or edit any admin section. ' +
  'Choose Department Manager for access to every department, or remove admin access if they don’t need it.'
