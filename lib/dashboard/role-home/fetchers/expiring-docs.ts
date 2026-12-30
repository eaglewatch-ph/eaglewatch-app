import { createClient } from '@/lib/supabase/server'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { DOC201_DOC_KEYS } from '@/lib/doc201/expiry'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type ExpiringDoc = { id: string; guardName: string; docLabel: string; expiryDate: string; daysLeft: number }

type Row = {
  id: string
  expiry_date: string
  document_types: { label: string | null }
  employees: { full_name: string | null }
}

/** 201 documents expiring within `withinDays` for guards whose home detachment is in scope, soonest first. The same
 *  eligibility rules as countGuardsByDocExpiry (lib/doc201/guard-expiry-counts.ts), so it lists nothing the 201 Files
 *  expiring list leaves out: 201 document types only (which also leaves out a resignation letter, #2607), no renewal under
 *  review, no inactive guard. `employee_document_records` RLS is permissive (select to authenticated), so the normal server
 *  client suffices; hard-scoped to the supervisor's detIds via an !inner employees embed. Throws when a read fails. */
export async function getExpiringDocsForDetachments(detIds: string[], withinDays = 30): Promise<ExpiringDoc[]> {
  if (detIds.length === 0) return []
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const horizon = addDaysPHT(today, withinDays)
  const rows = await selectAllInChunks<Row>(detIds, (ids) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('employee_document_records')
      .select('id, expiry_date, document_types!document_type_id!inner(label, key), employees!employee_id!inner(full_name, status, detachment_id)')
      .in('employees.detachment_id', ids)
      .not('employees.status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
      .in('document_types.key', DOC201_DOC_KEYS as unknown as string[])
      .not('expiry_date', 'is', null)
      .gte('expiry_date', today)
      .lte('expiry_date', horizon)
      .is('pending_renewal_id', null))
  return rows
    .map((r) => ({
      id: r.id,
      guardName: r.employees.full_name ?? 'Guard',
      docLabel: r.document_types.label ?? 'Document',
      expiryDate: r.expiry_date,
      daysLeft: Math.round(
        (new Date(r.expiry_date + 'T12:00:00Z').getTime() - new Date(today + 'T12:00:00Z').getTime()) / 86400000,
      ),
    }))
    .sort((a, b) => a.daysLeft - b.daysLeft)
}
