import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getSlotsNamingTerminalGuards } from '@/lib/dashboard/slot-terminal-guards'
import { NO_NAME_LABEL } from '@/lib/manpower/guard-name'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'slot-terminal-guards'
const LABEL = 'Manpower slots naming guards who have left'
const DRILL = '/dashboard/admin/anomalies/slot-terminal-guards'
const CLASSIFICATION = 'operations' as const

// A Manpower masterlist slot (or temp-out row) still carrying a guard whose
// employment ended — linked to a terminal record, or typed with a phone that
// belongs only to one. The store looks manned while nobody is deployable
// there; clear the slot or type the replacement. Unlinked rows resolve in the
// stores review panel; linked rows are retyped on the masterlist grid itself.
export const slotTerminalGuardsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let found: Awaited<ReturnType<typeof getSlotsNamingTerminalGuards>>
    try {
      found = await getSlotsNamingTerminalGuards(supabase)
    } catch {
      return {
        key: KEY, label: LABEL, classification: CLASSIFICATION,
        count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true,
      }
    }

    const { rows, phonesFailed } = found
    const items: AnomalyItem[] = rows.map((r) => {
      const statusLabel = STATUS_LABELS[r.employeeStatus as EmployeeStatus] ?? r.employeeStatus
      const where = r.slotNumber === null
        ? 'temporary out'
        : r.slotNumber === 5 ? 'Group Reliever' : `slot ${r.slotNumber}`
      const via = r.kind === 'typed-phone' ? ' · via typed phone' : ''
      return {
        id: r.rowKey,
        name: r.employeeName || r.typedName || NO_NAME_LABEL,
        subText: `${r.detachmentName ?? 'Unknown store'} · ${where} · ${statusLabel}${via}`,
        // Unlinked rows are worked in the stores review panel; linked ones are
        // retyped/cleared on the masterlist grid (McDonald's) or the SA
        // manpower page for other clients — the McDo grid is the admin surface.
        href: r.kind === 'typed-phone'
          ? '/dashboard/admin/master-lists/stores?panel=unlinked'
          : '/dashboard/admin/master-lists/stores',
        severity: 'warn',
      }
    })

    const count = items.length
    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count,
      severity: count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      ...(phonesFailed
        ? { partial: true, subtitle: 'partial — phone numbers could not be read; typed-phone rows may be missing', subtitleTone: 'danger' as const }
        : { subtitle: count > 0 ? 'Clear the slot or type the replacement guard' : undefined }),
    }
  },
}
