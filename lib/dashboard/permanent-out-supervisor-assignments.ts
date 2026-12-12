// Backstop finder for the "permanent-out supervisor assignments" anomaly.
//
// A `detachment_supervisors` row that points at a permanently-out employee
// (deceased / dismissed / resigned / backout / awol_permanent) is stale: the
// person no longer works there, yet the row keeps them on the detachment's
// Promotion Order sheet (and any other consumer of detachment_supervisors).
// The trg_clear_supervisor_assignment_on_permanent_out trigger
// (20260722160000) removes these automatically when status flips, so this scan
// should normally return nothing. It stays as a safety net for rows created by
// a path that bypasses the trigger — bulk imports run with
// session_replication_role = replica (triggers off), or a direct DB write.

import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export type PermanentOutSupervisorAssignment = {
  employee_id: string
  detachment_id: string
  full_name: string | null
  guard_code: string | null
  status: string
  position: string | null
  detachment_name: string | null
}

type JoinedRow = {
  employee_id: string
  detachment_id: string
  position: string | null
  employees: {
    full_name: string | null
    guard_code: string | null
    status: string | null
  } | null
  detachments: { name: string | null } | null
}

/**
 * Every `detachment_supervisors` row whose employee is permanently out. Joins
 * the employee (name / guard code / status) and the detachment name for the
 * drill list. Throws on query error so the caller can surface UNAVAILABLE.
 */
export async function getPermanentOutSupervisorAssignments(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient<any, any, any>,
): Promise<PermanentOutSupervisorAssignment[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_supervisors')
    .select(
      'employee_id, detachment_id, position, employees!inner(full_name, guard_code, status), detachments(name)',
    )
    .in('employees.status', EMPLOYEE_INACTIVE_STATUSES as unknown as string[])

  if (error) throw new Error(error.message)

  return ((data ?? []) as JoinedRow[]).map((r) => ({
    employee_id: r.employee_id,
    detachment_id: r.detachment_id,
    full_name: r.employees?.full_name ?? null,
    guard_code: r.employees?.guard_code ?? null,
    status: r.employees?.status ?? '',
    position: r.position,
    detachment_name: r.detachments?.name ?? null,
  }))
}
