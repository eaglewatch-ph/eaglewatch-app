// lib/doc201/old-scans-access.ts
// The ONE rule for who may see (and so act on) the Old Scans list: Human Resources view. The 201 Files Audit page (tab + slot), the Old Scans
// panel and the "Remove selected" server action call this (the Human Resources scan-retention page only checks Deployment view for its
// redirect and relies on the panel), so the view and the action cannot
// drift apart again (#1858: the action was gated on document edit only, which a Deployment-only editor passes).
import { canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'

export const OLD_SCANS_SECTION = 'human-resources'

export function canViewOldScans(access: AdminAccess | null): boolean {
  return canViewSection(access, OLD_SCANS_SECTION)
}
