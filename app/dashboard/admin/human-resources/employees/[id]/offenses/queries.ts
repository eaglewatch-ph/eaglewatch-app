import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { readFailed } from '../read-status'

// One row from employee_offenses, flattened for the profile tab. Holds both
// offenses (kind='offense', may have date_served + past-employment flag) and
// warnings (kind='warning', no date_served). The detachment is shown from the
// live linked record where matched, else the free-text snapshot for old sites.
export type EmployeeOffenseRow = {
  id: string
  kind: 'offense' | 'warning'
  date_reported: string | null
  deviation: string
  detachment_id: string | null
  detachment_name: string | null
  date_served: string | null
  is_past_employment: boolean
  remarks: string | null
}

/**
 * All offenses + warnings for one employee, newest first. Read via the
 * service-role client (mirrors the AWOL profile tab) — the profile route is
 * already HR-view-gated, and the table's own RLS would otherwise block the
 * embed-by-name read for some classifications. Sorted date_reported desc
 * (nulls last), created_at desc as a stable tiebreaker.
 * `null` = the read failed (the tab shows an alert); `[]` is a real "none on record".
 */
export async function listEmployeeOffenses(employeeId: string): Promise<EmployeeOffenseRow[] | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = createAdminClient()
  const res = await supabase
    .from('employee_offenses')
    .select(
      'id, kind, date_reported, deviation, detachment_id, detachment_name, date_served, is_past_employment, remarks, created_at, detachments!detachment_id(name)',
    )
    .eq('employee_id', employeeId)
    .order('date_reported', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
  if (readFailed(res) || !res.data) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (res.data as any[]).map((r) => ({
    id: String(r.id),
    kind: r.kind,
    date_reported: r.date_reported ?? null,
    deviation: r.deviation,
    detachment_id: r.detachment_id ?? null,
    // Prefer the live linked detachment name; fall back to the text snapshot.
    detachment_name: r.detachments?.name ?? r.detachment_name ?? null,
    date_served: r.date_served ?? null,
    is_past_employment: !!r.is_past_employment,
    remarks: r.remarks ?? null,
  }))
}
