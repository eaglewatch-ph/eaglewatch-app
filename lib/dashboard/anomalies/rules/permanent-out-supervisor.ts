import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getPermanentOutSupervisorAssignments } from '@/lib/dashboard/permanent-out-supervisor-assignments'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'permanent-out-supervisor'
const LABEL = 'Permanent-out supervisor assignments'
const DRILL = '/dashboard/admin/anomalies/permanent-out-supervisor'
const CLASSIFICATION = 'deployment' as const

// A `detachment_supervisors` row pointing at a permanently-out employee
// (deceased / dismissed / resigned / backout / awol_permanent). The person no
// longer works there, but the row keeps them on the detachment's Promotion
// Order sheet — and the detachment UI hides permanent-out rows, so it can't be
// removed by hand. The trg_clear_supervisor_assignment_on_permanent_out trigger
// clears these on status flip, so this should normally be empty; it stays as a
// backstop for rows that slip in via a trigger-bypassing bulk import or direct
// write. The drill offers a one-click clear (the only way to remove them).
export const permanentOutSupervisorRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getPermanentOutSupervisorAssignments(supabase)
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
      const statusLabel = STATUS_LABELS[r.status as EmployeeStatus] ?? r.status
      const detail = `${r.detachment_name ?? 'Detachment'} · ${statusLabel}${r.position ? ` · ${r.position}` : ''}`
      return {
        // Composite id: one employee can hold a stale row on several detachments.
        id: `${r.employee_id}:${r.detachment_id}`,
        name: r.full_name || '(no name)',
        href: `/dashboard/admin/human-resources/employees/${r.employee_id}/edit`,
        subText: r.guard_code ? `${detail} · ${r.guard_code}` : detail,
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
      subtitle: count > 0 ? 'Clear the stale assignment' : undefined,
    }
  },
}
