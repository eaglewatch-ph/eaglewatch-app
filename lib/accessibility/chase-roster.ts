// The active roster the chase classifier and the Overdue loader both read, in ONE request-scoped fetch: login ownership (resolveLoginOwners)
// must be decided over the same employees everywhere, or the By detachment table and the By guard list drift apart.
import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_II_ACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { ChaseEmployee } from './chase'

type EmployeeRow = {
  id: string; full_name: string | null; guard_code: string | null
  user_id: string | null; linked_user_ids: string[] | null
  detachment_id: string | null; is_placeholder: boolean | null
  // detachments.batch_id -> payroll_batches (the only FK between them): the To-one embed is an object, null when the detachment has no batch.
  detachments: { name: string | null; payroll_batches: { batch_number: string | number | null } | null } | null
}

/** Every active roster guard (OPEN placeholders dropped), as the classifier reads them. Throws on a failed read. Request-scoped. */
export const loadChaseRoster = cache(async (): Promise<ChaseEmployee[]> => {
  const supabase = await createClient()
  const emps = await fetchAllRows<EmployeeRow>(() =>
    supabase
      .from('employees')
      // employees has TWO detachment FKs → disambiguate the embed (h26).
      .select('id, full_name, guard_code, user_id, linked_user_ids, detachment_id, is_placeholder, detachments!detachment_id(name, payroll_batches(batch_number))')
      .in('status', [...EMPLOYEE_II_ACTIVE_STATUSES]),
  )
  return emps
    // OPEN placeholders (no guard code) are vacancies, not people to chase.
    .filter((e) => !(e.is_placeholder === true && e.guard_code == null))
    .map((e) => ({
      id: e.id, fullName: e.full_name, guardCode: e.guard_code, userId: e.user_id,
      linkedUserIds: e.linked_user_ids ?? [], detachmentId: e.detachment_id, detachmentName: e.detachments?.name ?? null,
      batchNumber: e.detachments?.payroll_batches?.batch_number ?? null,
    }))
})
