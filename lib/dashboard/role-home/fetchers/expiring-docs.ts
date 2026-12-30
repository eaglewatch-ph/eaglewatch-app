import { createClient } from '@/lib/supabase/server'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'

export type ExpiringDoc = { id: string; guardName: string; docLabel: string; expiryDate: string; daysLeft: number }

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Employee documents expiring within `withinDays` for guards whose home detachment
 *  is in scope. `employee_document_records` RLS is permissive (select to authenticated),
 *  so the normal server client suffices; hard-scoped to the supervisor's detIds via an
 *  !inner employees embed (so the detachment filter prunes the parent doc rows). */
export async function getExpiringDocsForDetachments(detIds: string[], withinDays = 30): Promise<ExpiringDoc[]> {
  if (detIds.length === 0) return []
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const horizon = addDaysPHT(today, withinDays)
  const inactive = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
  const out: ExpiringDoc[] = []
  for (const ids of chunk(detIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('employee_document_records')
      .select('id, expiry_date, document_types!document_type_id(label, key), employees!employee_id!inner(full_name, status, detachment_id)')
      .not('expiry_date', 'is', null)
      .gte('expiry_date', today)
      .lte('expiry_date', horizon)
      .in('employees.detachment_id', ids)
    // Thrown, never read as no document expiring.
    if (error) throw new Error(`expiring documents read failed: ${error.message}`)
    for (const r of (data ?? [])) {
      const emp = r.employees
      if (!emp || inactive.has(emp.status)) continue
      // A resignation letter's date is the last working day, not an expiry (#2607).
      if (r.document_types?.key === RESIGNATION_LETTER_DOC_KEY) continue
      const daysLeft = Math.round(
        (new Date(r.expiry_date + 'T12:00:00Z').getTime() - new Date(today + 'T12:00:00Z').getTime()) / 86400000,
      )
      out.push({
        id: r.id,
        guardName: emp.full_name ?? 'Guard',
        docLabel: r.document_types?.label ?? 'Document',
        expiryDate: r.expiry_date,
        daysLeft,
      })
    }
  }
  out.sort((a, b) => a.daysLeft - b.daysLeft)
  return out
}
