// lib/guard-requests/guard-scope.ts - may a supervisor read THIS guard's request details?
// Yes when the guard's current detachment or, for a guard out on loan, their HOME detachment is in the viewer's
// accessible set, or sits in the same pool as an in-scope detachment. A pool is the canonical LIVE one
// (lib/detachments/pools.ts): a main plus its live subs. Terminated / expired members and children of a dead main are NOT
// pooled, even though termination keeps detachments.parent_detachment_id.
// The home is not on the employee row (employees has one detachment column): an applied on_duty_borrowed movement moves
// employees.detachment_id to the borrowing site and keeps the home as prior_detachment_id on the OPEN loan
// (review_status 'borrowed', returned_at null; lib/movements/status-transitions.ts planEmployeePatch). The roster's
// "Borrowed out" rows read the home the same way, so a home supervisor can file for a guard they still see.
// The loan is read with the SERVICE-ROLE client: guard_movement_reports' only SELECT policy ("gmv: read scoped") admits the
// filer or a supervisor of the row's own detachment_id, so a supervisor of a MAIN cannot see a loan filed from one of its
// SUBs, and the pool rule below would never get the home. The read is one column, for one guard, and only feeds this
// yes/no answer; the caller has already passed requireSupervisorOrAdmin().
// isGuardOnRoster (filing) is narrower, and matches the supervisor roster page: no pool leg (a sibling sub's guard is refused); only the
// roster's employee types (guard / supervisor / sa; an office employee at the site is refused); the loan leg needs the guard's status to
// still be 'borrowed' (the roster drops a stale loan); and the row's own detachment must be THE supervised detachment the guard qualifies
// through (current detachment, or the open loan's home), not just any detachment the filer supervises.
// A guard id that is not a UUID is refused before any read (nothing typed reaches the logs).
// Every failure reads as "not in scope" (fail closed). Admins never reach this: the caller skips it for them.
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolvePools } from '@/lib/detachments/pools'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isUuid } from '@/lib/uuid'

/** The details read: direct detachment, open-loan home, or a live pool shared with an in-scope detachment. */
export function isGuardInScope(guardId: string, scopeIds: readonly string[]): Promise<boolean> {
  return guardScope(guardId, scopeIds, null)
}

/** The supervisor roster page's employee types (app/dashboard/supervisors-portal/roster/page.tsx). */
const ROSTER_EMPLOYEE_TYPES: readonly string[] = ['guard', 'supervisor', 'sa']

/** FILING for a guard into `detachmentId`: that detachment must be in scope AND the guard's roster row there (current detachment, or the home
 *  of a genuine open loan); a pool sibling or an office employee does not count. */
export function isGuardOnRoster(guardId: string, scopeIds: readonly string[], detachmentId: string): Promise<boolean> {
  return guardScope(guardId, scopeIds, detachmentId)
}

async function guardScope(guardId: string, scopeIds: readonly string[], filingDetachmentId: string | null): Promise<boolean> {
  if (scopeIds.length === 0) return false
  if (!isUuid(guardId)) return false // free text / empty: refuse before any read, so nothing typed reaches the logs
  const scope = new Set(scopeIds)
  const supabase = await createClient()
  const { data: emp, error } = await supabase.from('employees').select('detachment_id, employee_type, status').eq('id', guardId).maybeSingle()
  if (error) {
    console.error('[guard-scope] employee read failed', { guardId, error })
    return false // fail closed
  }
  if (!emp) return false

  if (filingDetachmentId !== null) {
    if (!scope.has(filingDetachmentId) || !ROSTER_EMPLOYEE_TYPES.includes(emp.employee_type)) return false
    if (emp.detachment_id === filingDetachmentId) return true // current detachment
    if (emp.status !== 'borrowed') return false // a stale loan: the roster no longer shows them
    const homes = await openLoanHomes(guardId)
    return homes !== null && homes.includes(filingDetachmentId) // home of the open loan; null = fail closed
  }

  if (emp.detachment_id && scope.has(emp.detachment_id)) return true // direct current detachment

  const homeDets = await openLoanHomes(guardId)
  if (homeDets === null) return false // fail closed
  if (homeDets.some((d) => scope.has(d))) return true // direct home detachment of an open loan

  const guardDets = [...new Set([emp.detachment_id, ...homeDets].filter((v): v is string => !!v))]
  if (guardDets.length === 0) return false
  try {
    const { pools, poolOf } = await resolvePools(supabase, guardDets, getRequestTodayPHT())
    for (const d of guardDets) {
      const pool = pools.get(poolOf.get(d) ?? '')
      if (pool && pool.memberIds.some((m) => scope.has(m))) return true
    }
    return false
  } catch (poolError) {
    console.error('[guard-scope] pool read failed', { guardId, error: poolError })
    return false // fail closed
  }
}

/** Home detachments of the guard's OPEN loans (service role, see the header), or null when the read fails. */
async function openLoanHomes(guardId: string): Promise<string[] | null> {
  try {
    const { data, error } = await createAdminClient()
      .from('guard_movement_reports')
      .select('prior_detachment_id')
      .eq('guard_id', guardId)
      .eq('movement_type', 'on_duty_borrowed')
      .eq('review_status', 'borrowed')
      .is('returned_at', null)
    if (error) throw error
    return ((data ?? []) as { prior_detachment_id: string | null }[])
      .map((l) => l.prior_detachment_id)
      .filter((v): v is string => !!v)
  } catch (error) {
    // Also covers a missing service-role key (createAdminClient throws).
    console.error('[guard-scope] loan read failed', { guardId, error })
    return null
  }
}
