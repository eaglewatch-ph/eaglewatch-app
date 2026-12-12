// lib/notifications/department-filter.ts
import type { AudienceTarget } from './registry-types'
import type { AdminClassification } from '@/lib/admin-rbac/sections'

/** True when a notification's audience reaches the given department. A row is
 *  relevant if it explicitly targets that department (class_admin/class_manager)
 *  OR reaches every department's admins (owner / department_manager_global /
 *  all_admins). */
export function audienceMatchesDepartment(
  audience: AudienceTarget[], dept: AdminClassification,
): boolean {
  return audience.some((t) =>
    ((t.t === 'class_admin' || t.t === 'class_manager') && t.c === dept) ||
    t.t === 'owner' || t.t === 'department_manager_global' || t.t === 'all_admins',
  )
}
