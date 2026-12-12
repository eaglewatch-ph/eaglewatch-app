// lib/sa-payroll/admin-access.ts
//
// THE rule for "may use the admin SA payroll surfaces": an admin who can VIEW reports-admin. Owner decision
// 2026-10-01 (every SA account carries the `supervisor` role, so a role is never an elevation). One predicate for
// the page gate (gateSaPayrollAdminPage), the dashboard card's visibility (AnomalyRule.visibleWhen) and the
// anomaly rule's own compute() — so the service-role drift read cannot run for a restricted admin from any caller.
import { canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'

export function canUseSaPayrollAdmin(access: AdminAccess | null): boolean {
  return !!access && access.isAdmin && canViewSection(access, 'reports-admin')
}
