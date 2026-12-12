// app/dashboard/admin/human-resources/employees/[id]/prior-employment/queries.ts
import { createClient } from '@/lib/supabase/server'
import type { PriorEmploymentRow } from '@/lib/experience/prior'

export async function listPriorEmployment(employeeId: string): Promise<PriorEmploymentRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('employee_prior_employment')
    .select('id, employer_name, position, start_date, end_date, is_security_role, notes')
    .eq('employee_id', employeeId)
    .order('start_date', { ascending: false, nullsFirst: false })
  if (error) throw error
  return (data ?? []) as PriorEmploymentRow[]
}
