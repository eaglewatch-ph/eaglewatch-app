// Shared reader: guards in the ACTIVE WORKFORCE (EMPLOYEE_ACTIVE_WORKFORCE_STATUSES: on duty,
// borrowed, issued AO, plus the temporary leave / discipline / misc states) whose `detachment_id`
// is NULL. A store-less guard is how a confirmed revert onto a closed store ends (Design 6 of the
// closed-store revert guard): the admin chose "restore without a store" and the guard now sits on
// no roster, so this list is the place they are not forgotten.
//
// In-process (bench) statuses are NOT in the set: a store-less `new_guard` / `for_interview` /
// `for_ojt` is legal (the roster builder relies on it, lib/roster/candidate-pool.ts), and the
// terminal statuses keep their last store on purpose. Reads the base `employees` table, not the
// effective-store view, so the count is the raw truth.
import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type ActiveGuardNoStore = {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string
}

export async function getActiveGuardsWithNoStore(supabase: SupabaseClient): Promise<ActiveGuardNoStore[]> {
  // Literal column list (employee column guard). `employee_type = 'guard'` excludes SAs and
  // supervisors, whose store is a different concept. The anomaly count and the drill-down both come
  // from this array, so it is PAGED (fetchAllRows), never `.limit(1000)`: a cap would silently hide
  // the guards past it. Ordered by full_name with `id` appended by fetchAllRows as the unique
  // tiebreak, so the offset pages neither overlap nor skip a guard (hard rules h17 / h18).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = await fetchAllRows<any>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code, status')
      .eq('employee_type', 'guard')
      .is('detachment_id', null)
      .in('status', [...EMPLOYEE_ACTIVE_WORKFORCE_STATUSES])
      .order('full_name', { ascending: true }),
  )

  return rows.map((r) => ({
    id: r.id as string,
    full_name: (r.full_name ?? null) as string | null,
    guard_code: (r.guard_code ?? null) as string | null,
    status: r.status as string,
  }))
}
