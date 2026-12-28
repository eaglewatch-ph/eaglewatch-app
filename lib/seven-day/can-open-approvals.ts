// Who may open 7th-Day Approvals. One rule for the page's redirect and the menu row, so the two cannot drift (issue #435).
// Server-side only: it reaches the access module. ./rights stays pure for the client components.
import { canEditSection, canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { sevenDayRights } from './rights'

/** Approvers only: admin tier with view and edit on SA reports. The 7th-Day Duty switch does not change who that is. */
export function canOpenSevenDayApprovals(roles: readonly string[], access: AdminAccess | null): boolean {
  return sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active: true }).canDecide
}
