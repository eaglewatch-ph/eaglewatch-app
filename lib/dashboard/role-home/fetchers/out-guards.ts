import { createClient } from '@/lib/supabase/server'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'

export type OutGuardsSummary = { outCount: number; overdueCount: number }

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Out-by-status guards whose home detachment is in scope + overdue returns. */
export async function getOutGuardsForDetachments(detIds: string[]): Promise<OutGuardsSummary> {
  if (detIds.length === 0) return { outCount: 0, overdueCount: 0 }
  const supabase = await createClient()

  let outCount = 0
  let overdueCount = 0
  for (const ids of chunk(detIds)) {
    const [out, overdue] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('employees')
        .select('id', { count: 'exact', head: true })
        .in('status', EMPLOYEE_OUT_GUARD_TRACKER_STATUSES as readonly string[])
        .in('detachment_id', ids),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('v_overdue_movements')
        .select('id', { count: 'exact', head: true })
        .in('detachment_id', ids),
    ])
    // Thrown, never read as zero guards out or overdue.
    const failed = out.error ?? overdue.error
    if (failed) throw new Error(`out guards count failed: ${failed.message}`)
    // A reply that never reached the server can carry neither an error nor a number.
    if (typeof out.count !== 'number' || typeof overdue.count !== 'number') throw new Error('out guards count returned nothing')
    outCount += out.count
    overdueCount += overdue.count
  }
  return { outCount, overdueCount }
}
