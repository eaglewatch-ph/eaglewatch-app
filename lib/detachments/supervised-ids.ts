// lib/detachments/supervised-ids.ts
// Set of detachment IDs that have at least one supervisor — used to resolve
// the "No supervisor" filter preset via a JS anti-join (the supervised set can
// exceed PostgREST's URL/.in() limits, so we never feed it into a query).
// Read from detachment_supervisors (the source of truth; sa_store_assignments
// is its auto-mirror — invariant #11). Chunked so we never hit the row cap.
// Permanent-out supervisors don't count as covering a site — their assignment
// rows persist as the historical record (PR #634), so filter by live status.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getSupervisedDetachmentIds(supabase: any): Promise<Set<string>> {
  const rows = await fetchAllRows<{ detachment_id: string | null }>(() =>
    supabase.from('detachment_supervisors')
      .select('detachment_id, employees!employee_id!inner(status)')
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST),
  )
  return new Set(rows.map((r) => r.detachment_id).filter((id): id is string => !!id))
}

// Set of detachment IDs that have at least one active Detachment Commander
// assigned — the "DC-covered" set. The complement against active detachments
// is "detachments without a DC" (the Tier-7 ops pill + its drill + the full
// dc-missing list all read this same set). Permanent-out DCs don't count as
// covering a site — their assignment rows persist as the historical record
// (PR #634), so filter by live employee status. `fetchAllRows` pages past the
// 1000-row cap so the covered set is always complete.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getDcCoveredDetachmentIds(supabase: any): Promise<Set<string>> {
  const rows = await fetchAllRows<{ detachment_id: string | null }>(() =>
    supabase.from('detachment_supervisors')
      .select('detachment_id, employees!employee_id!inner(status)')
      .eq('position', 'Detachment Commander')
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
      .order('id'),
  )
  return new Set(rows.map((r) => r.detachment_id).filter((id): id is string => !!id))
}
