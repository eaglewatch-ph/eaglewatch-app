import { canEditSection, type AdminAccess } from '@/lib/admin-rbac/access'

/**
 * Whether the supervisors-portal roster offers movement controls. submitGuardMovement lets an admin through on
 * reports-supervisor edit, but submitMovement's inner gate asks for Deployment edit (an admin filing applies the
 * movement at once, so the key follows the data, like master-lists/stores/bulk-drift-actions.ts). Offer the controls
 * only to an admin who passes both; a non-admin (supervisor) is never narrowed here.
 */
export function canFileRosterMovements(isAdmin: boolean, access: AdminAccess | null): boolean {
  return isAdmin ? canEditSection(access, 'deployment') && canEditSection(access, 'reports-supervisor') : true
}
