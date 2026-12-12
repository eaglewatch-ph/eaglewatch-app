// lib/dashboard/rbac-visibility.ts
//
// Shared helper: can a given AdminAccess snapshot see content tagged with
// a particular AdminClassification?
//
// This is distinct from canViewSection (which takes a section key and checks
// restriction rows) — here we check whether the viewer's own classification
// set includes the event's classification, bypassing the section-key axis
// entirely. Super-admins and department managers see everything.

import type { AdminAccess } from '@/lib/admin-rbac/access'
import type { AdminClassification } from '@/lib/admin-rbac/sections'

/** Can this viewer see content tagged with the given classification?
 *  Super-admins and department managers see everything (matching
 *  canViewSection's bypass); other admins see only classifications they hold.
 *  Null access (not an admin) sees nothing. */
export function canSeeClassification(
  access: AdminAccess | null,
  c: AdminClassification,
): boolean {
  if (!access) return false
  if (access.isSuperAdmin || access.isDepartmentManager) return true
  return access.classifications.includes(c)
}
