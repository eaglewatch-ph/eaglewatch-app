import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getOnDutyGuardsMissingGuardCode } from '@/lib/dashboard/onduty-missing-guard-code'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'onduty-missing-guard-code'
const LABEL = 'On-duty guards without a guard code'
const DRILL = '/dashboard/admin/anomalies/onduty-missing-guard-code'
const CLASSIFICATION = 'operations' as const

// Guards counted as on duty (on_duty or borrowed) whose `guard_code` is blank.
// The code is canonical and keys every attendance record (biometric scans,
// sound-offs, DTR, payroll), so a deployed guard with no code silently loses
// their manhours until an admin fills it in. Each item deep-links to the
// employee edit form — set the guard code there to clear the flag.
export const onDutyMissingGuardCodeRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getOnDutyGuardsMissingGuardCode(supabase)
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const site = r.detachment_name ?? 'No detachment'
      const statusLabel = STATUS_LABELS[r.status as EmployeeStatus] ?? r.status
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        // Set the guard code on the employee edit form to clear the flag.
        href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
        subText: `${site} · ${statusLabel} · no guard code`,
        severity: 'warn',
      }
    })

    const count = items.length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      subtitle: count > 0 ? 'Add a guard code on the employee record' : undefined,
    }
  },
}
