// lib/account-links/user-buckets.ts
//
// Pure helpers for the Manage Users page's "Admin accounts" bucket, shared by the
// page (which splits the rows) and the employee profile (which deep-links into
// the section an account lives in) so the two cannot disagree. Admin accounts are
// the admin TIER (admin / super_admin / department_manager — isAdminRole), not the
// literal 'admin' role bit that mergeAdminRoles() injects.
import { isAdminRole } from '@/lib/roles'

export type UserSectionAnchor = 'admin-accounts' | 'linked-accounts'

/** True when the account belongs in Manage Users → Admin accounts. */
export function isAdminAccount(roles: readonly string[] | null | undefined): boolean {
  return isAdminRole(roles)
}

/** Split rows into the Admin bucket and everyone else (order preserved). */
export function splitAdminAccounts<T extends { profile: { roles: readonly string[] | null | undefined } }>(
  rows: readonly T[],
): { adminRows: T[]; nonAdmin: T[] } {
  const adminRows: T[] = []
  const nonAdmin: T[] = []
  for (const r of rows) (isAdminAccount(r.profile.roles) ? adminRows : nonAdmin).push(r)
  return { adminRows, nonAdmin }
}

/** Section anchor for a LINKED account's deep link (precedence admin > linked). */
export function linkedAccountAnchor(roles: readonly string[] | null | undefined): UserSectionAnchor {
  return isAdminAccount(roles) ? 'admin-accounts' : 'linked-accounts'
}
