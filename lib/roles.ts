// Client-safe role helpers (no server-only imports).
// Server-only helpers like requireAdmin() live in lib/auth.ts.
import type { Profile, UserRole, OperationalRole } from '@/types/auth'
import { OPERATIONAL_ROLE_VALUES } from '@/types/auth'

// Operational roles toggleable in the Manage Users UI. Doesn't include
// the RBAC family (super_admin / department_manager) — those are managed
// through the Admin Classifications matrix.
export const ROLES: OperationalRole[] = [...OPERATIONAL_ROLE_VALUES]

// SuperAdmin and DepartmentManager are RBAC role values stored alongside
// the operational roles. These predicates are typed against `string[]` so
// they remain callable from places that haven't narrowed yet (raw DB
// reads via `(supabase as any)`).
export function hasSuperAdminRole(roles: readonly string[] | null | undefined): boolean {
  return !!roles && roles.includes('super_admin')
}

export function hasDepartmentManagerRole(roles: readonly string[] | null | undefined): boolean {
  return !!roles && roles.includes('department_manager')
}

// The admin tier: every role that counts as "an admin" for read/visibility
// checks. Used by isAdminRole() and by DB lookups for the admin pool
// (`.overlaps('roles', [...ADMIN_TIER_ROLES])`) so the two cannot drift.
export const ADMIN_TIER_ROLES = ['admin', 'super_admin', 'department_manager'] as const

export function isAdminRole(roles: readonly string[] | null | undefined): boolean {
  if (!roles) return false
  return ADMIN_TIER_ROLES.some((r) => roles.includes(r))
}

// The roles a profiles row may ACT on: its stored roles when `status === 'active'`, else none. A deactivated, pending
// or rejected profile keeps its stored roles, so a gate that reads a row's `roles` must see `status` too. This is the
// pure, client-safe core: server code calls activeRoles(profile) in lib/auth.ts (which delegates here); a gate that
// reads its own `profiles` row directly (`select('roles, status')`) calls this. `status` is a required key so a
// select that forgot it fails typecheck. Enforced by lib/__tests__/profile-roles-ratchet.test.ts.
export function activeRolesOf<R extends string>(
  row: { roles: readonly R[] | null | undefined; status: string | null | undefined } | null | undefined,
): R[] {
  return row?.status === 'active' && row.roles ? [...row.roles] : []
}

// A privileged profile is anyone who can hold the admin-role bit, whether
// via the legacy `admin` flag, the new `super_admin`, or `department_manager`.
// Used to decide whether a target user is "off-limits" for a regular admin
// to edit (only super_admin can touch privileged accounts).
export function isPrivilegedProfile(profile: Pick<Profile, 'roles'>): boolean {
  return isAdminRole(profile.roles)
}

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Admin',
  supervisor: 'Supervisor',
  sa: 'Security Assistant',
  guard: 'Guard',
  super_admin: 'Super Admin',
  department_manager: 'Department Manager',
  discipline_officer: 'Discipline Officer',
}

const ROLE_COLORS: Record<UserRole, string> = {
  admin: 'bg-red-100 text-red-800',
  supervisor: 'bg-blue-100 text-blue-800',
  sa: 'bg-green-100 text-green-800',
  guard: 'bg-gray-100 text-gray-800',
  super_admin: 'bg-purple-100 text-purple-800',
  department_manager: 'bg-orange-100 text-orange-800',
  discipline_officer: 'bg-rose-100 text-rose-800',
}

export function getRoleLabel(role: UserRole): string {
  return ROLE_LABELS[role]
}

const ROLE_SHORT_LABELS: Record<UserRole, string> = {
  admin: 'Admin',
  supervisor: 'Sup.',
  sa: 'SA',
  guard: 'Guard',
  super_admin: 'SuperAdm.',
  department_manager: 'Dept. Mgr.',
  discipline_officer: 'Disc. Off.',
}

export function getRoleShortLabel(role: UserRole): string {
  return ROLE_SHORT_LABELS[role]
}

export function getRoleColor(role: UserRole): string {
  return ROLE_COLORS[role]
}

export function hasRole(
  userRoles: UserRole[],
  required: UserRole | UserRole[]
): boolean {
  const check = Array.isArray(required) ? required : [required]
  return check.some((r) => userRoles.includes(r))
}

// Default OPERATIONAL roles to grant a linked user, derived from the employee
// record. The same rule is encoded in SQL twice — handle_new_user() (matches a
// brand-new auth user to an employee by EMAIL) and link_profile_via_guard_code()
// (self-service link by guard code) — so the admin link/unlink server actions
// grant what those two grant. Change one, change all three.
export function computeRolesForEmployeeType(
  employeeType: string | null | undefined
): UserRole[] {
  if (employeeType === 'sa') return ['guard', 'supervisor', 'sa']
  if (employeeType === 'supervisor') return ['guard', 'supervisor']
  // Head office holds NO operational role. An office account's access comes
  // entirely from the Admin Classifications matrix (super_admin /
  // department_manager / the 'admin' RLS-compat bit), which
  // withPreservedRbacRoles carries through every link / unlink / reset — so
  // returning [] here grants nothing and strips nothing. Returning ['guard']
  // (the old fallback) put head-office staff in the guard portal and inside
  // every guard-facing `roles @> ARRAY['guard']` read for no reason. An office
  // account with no admin role yet lands on /dashboard/notifications
  // (roleHomePath's fallback), which is the right place for one that hasn't
  // been provisioned — not the guard portal.
  // Mirrored in SQL by handle_new_user() and link_profile_via_guard_code();
  // all three must agree. See 20260915180000_office_link_grants_no_operational_role.
  if (employeeType === 'office') return []
  return ['guard']
}

// Merge a freshly-computed set of OPERATIONAL roles with any RBAC-family
// roles (super_admin / department_manager / the legacy 'admin' bit) that the
// account already carries. RBAC roles are granted through the Admin
// Classifications matrix, independent of the employee link, so the
// link / unlink / reset-profile flows must NOT strip them when they recompute
// operational roles. Stripping them would (a) revoke a manually-granted admin
// and (b) drop the 'admin' RLS-compat bit that the legacy RLS policies in
// docs/rls/admin-tier-baseline.json key on (admin-tier rewrite: they move to
// is_admin_tier(); CLAUDE.md invariant #18) — locking the account out, unrecoverable via
// the Manage Users UI. The now-dormant `discipline_officer` role is likewise
// preserved here (it's no longer in ROLES), so link / unlink / reset never strip
// it from a legacy account. Mirrors the preserve logic originally inline in
// updateUserRoles.
export function withPreservedRbacRoles(
  prevRoles: readonly UserRole[] | null | undefined,
  nextOperationalRoles: readonly UserRole[]
): UserRole[] {
  const operational = new Set<string>(ROLES)
  const preservedRbac = (prevRoles ?? []).filter((r) => !operational.has(r))
  // Dedup so an operational role present in both sides isn't duplicated.
  return Array.from(new Set<UserRole>([...nextOperationalRoles, ...preservedRbac]))
}
