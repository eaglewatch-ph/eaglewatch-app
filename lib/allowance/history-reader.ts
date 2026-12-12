// Server-only reader for the allowance history chart in the math drawer.
// Loads detachment_supervisor_allowance_audit rows for one (det, sup)
// pair and reconstructs 12 monthly snapshots via the pure helper.

import { createClient } from '@/lib/supabase/server'
import { buildMonthlyHistory, type AuditRow, type HistoryPoint } from './history'

export async function getAllowanceHistory(
  detachmentId: string,
  employeeId: string,
  months = 12,
): Promise<HistoryPoint[]> {
  const supabase = await createClient()
  const cutoff = new Date(Date.now() - months * 31 * 24 * 3600 * 1000).toISOString()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_supervisor_allowance_audit')
    .select('changed_at, op, new_row')
    .eq('detachment_id', detachmentId)
    .eq('employee_id', employeeId)
    .gte('changed_at', cutoff)
    .order('changed_at', { ascending: true })
  if (error) throw new Error(`Allowance history load failed: ${error.message}`)

  const audit = (data ?? []) as AuditRow[]
  const asOf = new Date(Date.now() + 8 * 3600 * 1000)
  return buildMonthlyHistory(audit, asOf, months)
}
