// lib/dashboard/launchpad/access.ts
import type { LaunchpadItem, AdminAccess } from './types'

/**
 * Filters Launchpad items by what the current admin can see.
 *
 * Rules:
 * - `requires: null`   → visible to any admin
 * - `requires: 'super_admin'` → only `isSuperAdmin` admins
 * - `section: <key>` → also needs `access.viewableSections` to list the key (the page's own section gate)
 * - `requires: AdminClassification` → `isSuperAdmin` (permissive default)
 *     OR classifications.includes(requires)
 *
 * The single source of truth for "can this admin see this item?". Consumed by
 * QuickActionRow, PowerUserRow, and SectionTileGrid — do not re-implement.
 */
export function filterByAccess<T extends LaunchpadItem>(items: T[], access: AdminAccess): T[] {
  return items.filter(item => {
    if (item.section && !(access.viewableSections ?? []).includes(item.section)) return false
    if (item.requires === null || item.requires === undefined) return true
    if (item.requires === 'super_admin') return access.isSuperAdmin
    if (access.isSuperAdmin) return true
    return (access.classifications as readonly string[]).includes(item.requires)
  })
}
