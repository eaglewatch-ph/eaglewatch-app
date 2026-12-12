import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getGuardsOnTerminatedDetachments } from '@/lib/dashboard/guards-on-terminated-detachments'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'guards-terminated-detachment'
const LABEL = 'Guards on terminated detachments'
const DRILL = '/dashboard/admin/anomalies/guards-terminated-detachment'
const CLASSIFICATION = 'operations' as const

// Active-workforce guards still assigned to a detachment that has been
// terminated. Their sound-offs keep landing on a store the DMC grid no longer
// shows ("unmatched"), so coverage/manhours quietly leak until an admin
// reassigns them. Each item deep-links to the employee edit form — change the
// detachment there to clear the flag.
export const guardsTerminatedDetachmentRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getGuardsOnTerminatedDetachments(supabase)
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
      const detail = `${r.detachment_name ?? 'Terminated detachment'} (terminated) · ${statusLabel}`
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        // Reassign by editing the employee's detachment.
        href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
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
      subtitle: count > 0 ? 'Reassign to an active detachment' : undefined,
    }
  },
}
