// lib/nav/account-roles.ts
//
// Which role badges the account menu shows. Display only — never use this for
// a permission check (use hasRole / the RBAC helpers).
//
// Every admin tier carries a base 'admin' role (mergeAdminRoles() adds it for
// RLS compatibility until the admin-tier retirement project, R3 in docs/rls/README.md;
// invariant #18), so a Super Admin used to show two chips:
// "Admin" and "Super Admin". The higher role implies admin, so it is dropped
// whenever super_admin or department_manager is present.
//
// Order = the primary badge first (AccountMenu shows roles[0] as the main chip). Real
// SAs are stored [guard, supervisor, sa] and supervisors [guard, supervisor], so stored
// order would badge every SA as "Guard". Operational roles therefore run highest first:
// sa, supervisor, guard (SA above supervisor: owner decision 2026-10-19, "SA role wins").

import type { UserRole } from '@/types/auth'

const LEAD: readonly UserRole[] = ['super_admin', 'department_manager', 'admin']
const OPERATIONAL: readonly UserRole[] = ['sa', 'supervisor', 'guard']
const RANKED: readonly UserRole[] = [...LEAD, ...OPERATIONAL]

/** Distinct roles for display: admin-family first (highest first), then sa,
 *  supervisor, guard, then any other role in stored order, and 'admin' omitted when an elevated admin role implies it. */
export function displayRoles(roles: readonly UserRole[]): UserRole[] {
  const unique = Array.from(new Set(roles))
  const elevated = unique.includes('super_admin') || unique.includes('department_manager')
  // admin-literal-ok: display only: hides the injected admin role bit under an elevated role (owner ruling 2026-10-08, group F)
  const shown = elevated ? unique.filter((r) => r !== 'admin') : unique
  return [...RANKED.filter((r) => shown.includes(r)), ...shown.filter((r) => !RANKED.includes(r))]
}
