import type { AnomalyRule, AnomalyResult } from '../types'
import { THRESHOLDS } from '../thresholds'
import { isOverdue } from '@/lib/accessibility/overdue'
import { complianceRate } from '@/lib/accessibility/compliance'
import { groupProfilesByGuard, groupMaxStamp } from '@/lib/accessibility/group'
import { fetchMultiAccountLinks } from '@/lib/accessibility/resolve'
import { isAdminRole } from '@/lib/roles'

export function belowComplianceThreshold(rate: number, minPct: number): boolean {
  return rate < minPct
}

const DRILL = '/dashboard/admin/deployment/accessibility?tab=overdue'

export const accessibilityComplianceRule: AnomalyRule = {
  key: 'accessibility-compliance',
  label: 'Accessibility compliance below target',
  classification: 'deployment',

  async compute({ supabase }): Promise<AnomalyResult> {
    const now = Date.now()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [{ data, error }, links] = await Promise.all([
      (supabase as any)
        .from('profiles')
        .select('id, roles, last_accessibility_at')
        .eq('status', 'active'),
      fetchMultiAccountLinks(supabase),
    ])

    if (error) {
      return {
        key: 'accessibility-compliance',
        label: 'Accessibility compliance below target',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const active = (data as Array<{ id: string; roles: string[] | null; last_accessibility_at: string | null }>)
      .filter((p) => !isAdminRole(p.roles))
    // Guard-centric: linked accounts collapse to one guard, matching the
    // Overdue tab's row population (and the metric strip's rate).
    const groups = Array.from(groupProfilesByGuard(active, links).values())
    const overdue = groups.filter((g) => isOverdue(groupMaxStamp(g), now))
    const rate = complianceRate({ activeCount: groups.length, overdueCount: overdue.length })
    const below = belowComplianceThreshold(rate, THRESHOLDS.accessibilityComplianceMinPct)

    return {
      key: 'accessibility-compliance',
      label: 'Accessibility compliance below target',
      classification: 'deployment',
      count: below ? overdue.length : 0,
      severity: below ? 'warn' : 'ok',
      items: [],
      subtitle: `${rate}% up to date (target ${THRESHOLDS.accessibilityComplianceMinPct}%)`,
      subtitleTone: below ? 'danger' : 'info',
      drillHref: DRILL,
    }
  },
}
