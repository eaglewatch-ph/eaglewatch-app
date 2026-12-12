import { createClient } from '@/lib/supabase/server'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Count of guards on day-off today, home detachment in scope, from two sources:
 *   1. A filed day_off sound-off at an in-scope detachment.
 *   2. employees.status materialized to 'swap_day_off' / 'consecutive_day_off'
 *      (home detachment in scope) — the daily cron
 *      (supabase/migrations/20260518100400_cron_materialize_requests.sql) flips
 *      this on an approved Swap/Consecutive Day-off request's start_date and
 *      auto-returns the guard to on_duty after (1 day for swap, 2 for consec;
 *      cancellation also reverts) — a live signal, more robust than re-deriving
 *      from guard_requests date math.
 *  Either source can be a worked shift: a guard who also filed a Start today
 *  (any detachment) is on duty, not on day-off, so they're excluded — mirrors
 *  the DTR rule and the shared precedence core (see lib/soundoff/duty-state.ts). */
export async function getDayOffsForDetachments(detIds: string[]): Promise<number> {
  if (detIds.length === 0) return 0
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // PHT-correct day bounds: the naive `${today}T00:00:00.000Z` shape is 08:00
  // PHT, so early-morning-PHT starts (and the day_offs alongside them) fell into
  // the wrong bucket and were missed. See lib/datetime/pht.ts.
  const { gteUtc: dayStart, lteUtc: dayEnd } = phtDayBoundsUtc(today)

  // Distinct guards who filed a day_off today at an in-scope detachment.
  const dayOffGuardIds = new Set<string>()
  for (const ids of chunk(detIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('guard_soundoffs').select('guard_id')
      .eq('type', 'day_off').in('detachment_id', ids)
      .gte('submitted_at', dayStart).lte('submitted_at', dayEnd)
      .is('deleted_at', null)
    for (const r of (data ?? []) as { guard_id: string }[]) dayOffGuardIds.add(r.guard_id)
  }

  // Materialized swap/consec day-offs, home detachment in scope. `status` values
  // are literal here — no exported constant covers exactly this pair (see
  // lib/employee-statuses.ts); the cron that sets them lives in
  // supabase/migrations/20260518100400_cron_materialize_requests.sql.
  for (const ids of chunk(detIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('employees').select('id')
      .in('detachment_id', ids)
      .in('status', ['swap_day_off', 'consecutive_day_off'])
    for (const r of (data ?? []) as { id: string }[]) dayOffGuardIds.add(r.id)
  }
  if (dayOffGuardIds.size === 0) return 0

  // Drop any of those guards who also filed a Start today — they worked.
  const workedGuardIds = new Set<string>()
  for (const ids of chunk([...dayOffGuardIds])) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('guard_soundoffs').select('guard_id')
      .eq('type', 'start').in('guard_id', ids)
      .gte('submitted_at', dayStart).lte('submitted_at', dayEnd)
      .is('deleted_at', null)
    for (const r of (data ?? []) as { guard_id: string }[]) workedGuardIds.add(r.guard_id)
  }

  let count = 0
  for (const g of dayOffGuardIds) if (!workedGuardIds.has(g)) count++
  return count
}
