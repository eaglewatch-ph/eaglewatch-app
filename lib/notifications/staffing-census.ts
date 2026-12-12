// lib/notifications/staffing-census.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isAdminRole } from '@/lib/roles'
import type { StaffingCensus } from './audience-reach'

/** One pass over active profiles → head-counts for every static audience
 *  target the registry can name. Service-role: the Settings page needs the
 *  true org-wide count, and its own RBAC gate already ran.
 *
 *  fetchAllRows because profiles is well past PostgREST's 1000-row cap
 *  (~705 active today, but the cap applies to the unfiltered read). */
export async function getStaffingCensus(): Promise<StaffingCensus> {
  const admin = createAdminClient()
  const rows = await fetchAllRows<{
    roles: string[] | null
    admin_classifications: string[] | null
    manager_classifications: string[] | null
  }>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('profiles')
      .select('roles, admin_classifications, manager_classifications')
      .eq('status', 'active'),
  )

  const census: StaffingCensus = {
    superAdmins: 0, departmentManagers: 0, admins: 0,
    adminClass: {}, managerClass: {},
  }

  for (const r of rows) {
    const roles = r.roles ?? []
    if (roles.includes('super_admin')) census.superAdmins++
    if (roles.includes('department_manager')) census.departmentManagers++
    // admin-literal-ok: kept for the admin-role retirement's R2 recipient-parity step (owner ruling 2026-10-08)
    if (roles.includes('admin')) census.admins++
    for (const c of r.admin_classifications ?? [])
      census.adminClass[c] = (census.adminClass[c] ?? 0) + 1
    // Manager notices go to admin-tier logins only (resolve-audience profileFilterFor), so a
    // stale Manager classification on a non-admin is not a recipient.
    if (isAdminRole(roles))
      for (const c of r.manager_classifications ?? [])
        census.managerClass[c] = (census.managerClass[c] ?? 0) + 1
  }
  return census
}
