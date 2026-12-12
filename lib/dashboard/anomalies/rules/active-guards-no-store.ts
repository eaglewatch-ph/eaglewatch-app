import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getActiveGuardsWithNoStore } from '@/lib/dashboard/active-guards-no-store'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'active-guards-no-store'
const LABEL = 'Active guards with no store'
const DRILL = '/dashboard/admin/anomalies/active-guards-no-store'
const CLASSIFICATION = 'operations' as const

// Guards in the active workforce whose `detachment_id` is blank. The usual cause is a revert
// (cancel / undo) whose prior store has since closed: the admin confirmed "restore without a store",
// so the guard is back at work but on no roster. Bench statuses (new_guard / for_interview / for_ojt)
// are excluded — a store-less guard is legal there. Each item deep-links to the employee edit form;
// assigning a store there clears the flag.
export const activeGuardsNoStoreRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getActiveGuardsWithNoStore(supabase)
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
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        // Assign a store on the employee edit form to clear the flag.
        href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
        subText: `${statusLabel} · no store`,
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
      subtitle: count > 0 ? 'Assign a store on the employee record' : undefined,
    }
  },
}
