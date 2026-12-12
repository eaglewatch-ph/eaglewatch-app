// lib/detachments/dc-shared-roster.ts
//
// Computes the supervisors-portal/roster href for an employee.
//
// Detachment Commanders sometimes oversee multiple detachments (e.g. one
// DC owning Abiva Publishing + Abiva Warehouse Tarlac + Hiyas Press). When
// the employee belongs to such a shared cluster, the roster link should
// show ALL detachments the DC commands, not just the employee's one.
//
// Mechanism:
//   1. Find the DC of the employee's detachment via detachment_supervisors
//      where position = 'Detachment Commander'.
//   2. Find every detachment that same DC commands.
//   3. If >1 → use ?dets=<csv>; if 1 → use ?det=<id>.
//
// Returns null when the employee has no detachment_id (caller renders the
// shortcut as disabled with a Tooltip — same pattern as View on detachment).

const ROSTER_BASE = '/dashboard/supervisors-portal/roster'

export async function getRosterHrefForEmployee(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string | null,
): Promise<string | null> {
  if (!detachmentId) return null

  // 1. Find the DC of this detachment.
  const dcRes = await supabase
    .from('detachment_supervisors')
    .select('employee_id')
    .eq('detachment_id', detachmentId)
    .eq('position', 'Detachment Commander')
    .maybeSingle()

  const dcEmployeeId: string | undefined = dcRes.data?.employee_id

  if (!dcEmployeeId) {
    // No DC on file — fall back to the employee's own detachment.
    return `${ROSTER_BASE}?det=${detachmentId}`
  }

  // 2. Find every detachment that DC commands.
  const detsRes = await supabase
    .from('detachment_supervisors')
    .select('detachment_id')
    .eq('employee_id', dcEmployeeId)
    .eq('position', 'Detachment Commander')

  const dets: string[] = (detsRes.data ?? []).map((r: { detachment_id: string }) => r.detachment_id)

  if (dets.length <= 1) {
    return `${ROSTER_BASE}?det=${detachmentId}`
  }
  return `${ROSTER_BASE}?dets=${dets.join(',')}`
}

