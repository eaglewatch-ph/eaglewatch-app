// Who may APPROVE a Non-Compliance deviation (owner decision 2026-12-21): only the admin tier holding view AND edit on the `reports-sa`
// section, the same approver rule as 7th-Day Duty (sevenDayRights().canDecide). An SA or supervisor keeps `reason` and `for_discipline` for
// their own sites but never approves, not even their own justification. The record_deviation_action RPC enforces the same rule
// (is_admin_tier() + can_edit_reports_sa_section()); this mirror gates the server action and the Approve… menu item.
import { canEditSection, canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { sevenDayRights } from '@/lib/seven-day/rights'

export function canApproveDeviation(access: AdminAccess | null): boolean {
  if (!access || !access.isActive) return false
  return sevenDayRights({
    roles: access.roles,
    viewSA: canViewSection(access, 'reports-sa'),
    editSA: canEditSection(access, 'reports-sa'),
    active: true, // the approver rule only; the 7th-Day Duty switch does not gate Non-Compliance approvals
  }).canDecide
}
