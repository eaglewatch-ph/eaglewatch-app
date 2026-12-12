// lib/dashboard/anomalies/visibility.ts
//
// Which anomaly cards a viewer gets: their classification, and — for a card
// whose drill-down page only super admins can open — super admin as well.

import type { AdminAccess } from '@/lib/admin-rbac/access'
import { canSeeClassification } from '@/lib/dashboard/rbac-visibility'
import type { AnomalyRule } from './types'

export function isAnomalyRuleVisible(
  rule: Pick<AnomalyRule, 'classification' | 'alsoVisibleTo' | 'superAdminOnly' | 'visibleWhen'>,
  access: AdminAccess | null,
): boolean {
  if (rule.superAdminOnly && !access?.isSuperAdmin) return false
  if (rule.visibleWhen && !rule.visibleWhen(access)) return false
  return canSeeClassification(access, rule.classification)
    || (rule.alsoVisibleTo ?? []).some((c) => canSeeClassification(access, c))
}
