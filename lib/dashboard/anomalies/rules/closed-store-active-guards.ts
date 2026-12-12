// lib/dashboard/anomalies/rules/closed-store-active-guards.ts
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getClosedStoresWithActiveGuards } from '@/lib/dashboard/closed-stores-active-guards'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import { formatDatePHT } from '@/lib/datetime/pht'

const KEY = 'closed-store-active-guards'
const LABEL = 'Guards on closed stores'
const DRILL = '/dashboard/admin/anomalies/closed-store-active-guards'
const CLASSIFICATION = 'operations' as const

// Active-workforce guards still assigned to a detachment whose McDonald's store
// was CLOSED in a quarterly import. Closing a store doesn't terminate the
// detachment, so these guards keep manning a shut site until reassigned/offboarded.
export const closedStoreActiveGuardsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getClosedStoresWithActiveGuards(supabase)
    } catch {
      return { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const statusLabel = STATUS_LABELS[r.status as EmployeeStatus] ?? r.status
      const closed = r.closed_at ? `closed ${formatDatePHT(r.closed_at.slice(0, 10))}` : 'closed'
      const detail = `${r.store_name || r.detachment_name || 'Closed store'} (${closed}) · ${statusLabel}`
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
        subText: r.guard_code ? `${detail} · ${r.guard_code}` : detail,
        severity: 'warn',
      }
    })

    const count = items.length
    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION, count,
      severity: count > 0 ? 'warn' : 'ok', items, drillHref: DRILL,
      subtitle: count > 0 ? 'Reassign or offboard from the closed store' : undefined,
    }
  },
}
