// app/dashboard/admin/human-resources/employees/[id]/prior-employment/queries.ts
import { createClient } from '@/lib/supabase/server'
import type { PriorEmploymentRow } from '@/lib/experience/prior'
import { readFailed } from '../read-status'

export async function listPriorEmployment(employeeId: string): Promise<PriorEmploymentRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('employee_prior_employment')
    .select('id, employer_name, position, start_date, end_date, is_security_role, notes')
    .eq('employee_id', employeeId)
    .order('start_date', { ascending: false, nullsFirst: false })
  // A network failure can come back with no error object: it is still a failed read, never an empty list.
  if (readFailed(res)) throw res.error ?? new Error('prior-employment read did not reach the server')
  return (res.data ?? []) as PriorEmploymentRow[]
}
