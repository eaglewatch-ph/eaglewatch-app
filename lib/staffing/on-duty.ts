// The ONE on-duty rule (spec D3/D4), mirrored in SQL by compute_demand_snapshot's pool_staff CTE
// (supabase/migrations/20261012120100_sub_detachments_snapshot.sql). Change both together.
//   on duty  = guard/supervisor with effective status on_duty|borrowed, at employees.detachment_id;
//              an SA only when that detachment is the Eaglewatch main office; office staff never.
//   incoming = same employee-type rule, stored status issued_assignment_order (never on duty).
//   effective status = 'awol_unverified' when the guard has a v_overdue_movements row (the roster rule,
//              app/dashboard/supervisors-portal/roster/page.tsx:650), else the stored status.
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'

export const D3_ON_DUTY_STATUSES = EMPLOYEE_ON_DUTY_COUNTED_STATUSES
export const INCOMING_STATUS = 'issued_assignment_order' as const
const ON_DUTY = new Set<string>(D3_ON_DUTY_STATUSES)

export type StaffRow = { id: string; detachment_id: string | null; employee_type: string; status: string }
type CountOpts = { overdueIds: ReadonlySet<string>; mainOfficeId: string | null }

export function effectiveStatus(stored: string, overdue: boolean): string {
  return overdue ? 'awol_unverified' : stored
}

function countsAsStaff(r: StaffRow, mainOfficeId: string | null): boolean {
  if (r.employee_type === 'guard' || r.employee_type === 'supervisor') return true
  return r.employee_type === 'sa' && mainOfficeId !== null && r.detachment_id === mainOfficeId
}

export function staffCounts(rows: readonly StaffRow[], opts: CountOpts): { onDuty: number; incoming: number } {
  let onDuty = 0
  let incoming = 0
  for (const r of rows) {
    if (!countsAsStaff(r, opts.mainOfficeId)) continue
    const eff = effectiveStatus(r.status, opts.overdueIds.has(r.id))
    if (ON_DUTY.has(eff)) onDuty++
    else if (eff === INCOMING_STATUS) incoming++
  }
  return { onDuty, incoming }
}

export function staffCountsByDetachment(rows: readonly StaffRow[], opts: CountOpts): Map<string, { onDuty: number; incoming: number }> {
  const byDet = new Map<string, StaffRow[]>()
  for (const r of rows) {
    if (!r.detachment_id) continue
    const list = byDet.get(r.detachment_id) ?? []
    list.push(r)
    byDet.set(r.detachment_id, list)
  }
  const out = new Map<string, { onDuty: number; incoming: number }>()
  for (const [id, list] of byDet) out.set(id, staffCounts(list, opts))
  return out
}
