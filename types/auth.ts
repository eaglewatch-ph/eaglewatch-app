// Operational roles (toggleable in the Manage Users UI). These are what
// `lib/roles.ts:ROLES` exposes for rendering.
export const OPERATIONAL_ROLE_VALUES = ['supervisor', 'sa', 'guard'] as const
export type OperationalRole = typeof OPERATIONAL_ROLE_VALUES[number]

// RBAC family roles, managed through the Admin Classifications matrix
// rather than the user-edit role checkboxes.
export const RBAC_ROLE_VALUES = ['super_admin', 'department_manager'] as const
export type RbacRole = typeof RBAC_ROLE_VALUES[number]

// Full union — anything that legitimately appears in profiles.roles.
export const ROLE_VALUES = [...OPERATIONAL_ROLE_VALUES, ...RBAC_ROLE_VALUES] as const
// Two roles are excluded from OPERATIONAL_ROLE_VALUES (no longer user-assignable
// in the Manage Users UI) but kept in UserRole because existing DB rows and
// dormant machinery still legitimately carry / key on them:
//  - 'admin': the RLS-compat auto-inject in mergeAdminRoles() still produces it
//    (the legacy RLS policies in docs/rls/admin-tier-baseline.json depend on it;
//    admin-tier rewrite: they move to is_admin_tier()). Do not remove until the
//    admin-tier retirement project (R3, docs/rls/README.md).
//  - 'discipline_officer': retired in favour of the Discipline DEPARTMENT —
//    admins carrying the `discipline` classification get case authority via
//    requireDisciplineEditor / canViewDiscipline, so the standalone role is no
//    longer needed. Nobody currently holds it, but its DO portal, role-home
//    cards, IAS-signer column and notification audience stay intact and fully
//    functional should a legacy account ever carry it.
export type UserRole = OperationalRole | RbacRole | 'admin' | 'discipline_officer'
export type UserStatus = 'pending' | 'active' | 'inactive'

export interface Profile {
  id: string
  email: string
  full_name: string | null
  roles: UserRole[]
  status: UserStatus
  created_at: string
  guard_code_input: string | null
  first_name: string | null
  middle_name: string | null
  last_name: string | null
  suffix: string | null
  contact_number: string | null
  profile_form_submitted_at: string | null
  /** The person's own "I'm head-office staff, no guard code" statement from /profile-setup (a claim, grants nothing). Optional: absent on a narrower select(). */
  office_staff_claim?: boolean
  last_accessibility_at: string | null
  // RBAC v2 — the departments an admin can access / manages. Present on the
  // profiles row (set via the Admin Classifications matrix or the Manage Users
  // "Admin access" section). Optional so callers that build a Profile from a
  // narrower select() don't have to supply them.
  admin_classifications?: string[] | null
  manager_classifications?: string[] | null
}
