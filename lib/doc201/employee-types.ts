// lib/doc201/employee-types.ts
// employee id -> employees.employee_type, for the "hard copies to bring" surfaces: the copy-status projection (doc201_copy_status) does not
// carry the type, and the role tag (./staff-tag) must sit beside a supervisor / SA / office name there too (#1762). ONE paged read of the
// tagged types (supervisor / sa / office: a few hundred rows) instead of a per-id fan-out; ids absent from the map are guards (no tag). The tag
// is a label, not the need: a failed read logs a constant message and yields an EMPTY map (names print untagged) instead of failing a list or
// checklist whose content is the document.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export async function loadEmployeeTypes(supabase: any, employeeIds: readonly string[]): Promise<Map<string, string | null>> {
  const wanted = new Set(employeeIds)
  const out = new Map<string, string | null>()
  if (wanted.size === 0) return out
  try {
    // Unique order by id (fetchAllRows' default tiebreak) keeps the OFFSET pages stable (h17/h18).
    const rows = await fetchAllRows<{ id: string; employee_type: string | null }>(
      () => supabase.from('employees').select('id, employee_type').in('employee_type', ['supervisor', 'sa', 'office']),
    )
    for (const r of rows) if (wanted.has(r.id)) out.set(r.id, r.employee_type ?? null)
  } catch (error) {
    console.error('[doc201] loadEmployeeTypes', { error })
    return new Map()
  }
  return out
}
