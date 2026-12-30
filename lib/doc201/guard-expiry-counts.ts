import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { addDaysPHT } from '@/lib/datetime/pht'
import { DOC201_DOC_KEYS, DOC201_EXPIRING_WINDOW_DAYS } from '@/lib/doc201/expiry'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/**
 * How many guards of these detachments have a 201 document already expired, and how many have one about to expire. The
 * portal's tab badge and the Dashboard's to-do row both read this: the same rule, so equal for the same detachments (the
 * badge counts all of a supervisor's sites, the row the header's pick). Throws when a read fails.
 *
 * Guards, not documents: a head count would count records. The two sets are read at once and split on `today`, so they
 * cannot disagree across midnight. LESC is left out on purpose (licence dates live on employees.license_expiry_date).
 */
export async function countGuardsByDocExpiry(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient<any, any, any>,
  detachmentIds: string[],
  today: string,
): Promise<{ expired: number; expiring: number }> {
  const end = addDaysPHT(today, DOC201_EXPIRING_WINDOW_DAYS)
  // selectALLInChunks, not selectInChunks: chunking is by DETACHMENT, so one chunk's row count is unbounded (a single
  // site can carry hundreds of expired documents) and PostgREST caps a response at 1000 rows no matter what .limit()
  // says; a truncated chunk would quietly undercount. FK-qualified embeds match the admin expiring-files query.
  const rows = await selectAllInChunks<{ employee_id: string; expiry_date: string | null }>(
    detachmentIds,
    (chunk) =>
      supabase
        .from('employee_document_records')
        .select('employee_id, expiry_date, employees!employee_id!inner(detachment_id, status), document_types!document_type_id!inner(key)')
        .in('employees.detachment_id', chunk)
        .not('employees.status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
        .in('document_types.key', DOC201_DOC_KEYS as unknown as string[])
        .not('expiry_date', 'is', null)
        .lte('expiry_date', end)
        .is('pending_renewal_id', null),
  )
  const expired = new Set<string>()
  const expiring = new Set<string>()
  for (const r of rows) {
    if (!r.expiry_date) continue
    if (r.expiry_date < today) expired.add(r.employee_id)
    else expiring.add(r.employee_id)
  }
  return { expired: expired.size, expiring: expiring.size }
}
