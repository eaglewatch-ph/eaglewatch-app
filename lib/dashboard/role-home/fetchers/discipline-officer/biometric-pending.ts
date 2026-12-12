import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Count of biometric_violations rows with status='pending'.
 * Uses the service-role client so RLS doesn't filter rows regardless of viewer role bits.
 */
export async function getBiometricPendingCount(): Promise<number> {
  const sb = createAdminClient() as any
  const { count } = await sb
    .from('biometric_violations')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'pending')
  return count ?? 0
}

/** A single pending violation row for display in the dashboard card. */
export type BiometricPendingRow = {
  id: string
  batchId: string | null
  guardName: string
  guardCode: string | null
  violationType: string
  workDate: string
}

type EmpEmbed = { full_name: string | null; guard_code: string | null }

/** Resolve the embedded employees join defensively — PostgREST may return an object or array. */
function resolveEmp(emp: EmpEmbed | EmpEmbed[] | null): { name: string; code: string | null } {
  const r = Array.isArray(emp) ? emp[0] : emp
  return { name: r?.full_name ?? '—', code: r?.guard_code ?? null }
}

/**
 * Top-N oldest pending biometric violations (work_date asc = longest-waiting = most urgent).
 * Uses the same service-role admin client as getBiometricPendingCount.
 * Returns [] on no data or error — never throws.
 */
export async function getBiometricPendingList(limit = 5): Promise<BiometricPendingRow[]> {
  try {
    const sb = createAdminClient() as any
    const { data } = await sb
      .from('biometric_violations')
      .select('id, import_batch_id, guard_id, violation_type, work_date, shift, status, employees!guard_id(full_name, guard_code)')
      .eq('status', 'pending')
      .order('work_date', { ascending: true })
      .limit(limit)
    if (!data) return []
    return (data as any[]).map((r): BiometricPendingRow => {
      const emp = resolveEmp(r.employees)
      return {
        id: r.id,
        batchId: r.import_batch_id ?? null,
        guardName: emp.name,
        guardCode: emp.code,
        violationType: r.violation_type,
        workDate: r.work_date,
      }
    })
  } catch {
    return []
  }
}
