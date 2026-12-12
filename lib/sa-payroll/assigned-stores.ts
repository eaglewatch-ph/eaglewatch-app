// lib/sa-payroll/assigned-stores.ts
//
// "Assigned stores" of an SA = detachments linked to them in detachment_supervisors with position 'Security Assistant' (the relation
// sa_supervised_client_ids() uses, 20260604145000). Invariant 11: read detachment_supervisors, NEVER the mirrored sa_store_assignments, and
// skip orphan rows whose detachment is missing. The relation holds only the CURRENT assignment (no effective dates), so callers must label
// the result "currently assigned", never present it as a past day's plan.
import { readFailed } from '@/lib/sa-payroll/read-failed'

export type AssignedStore = { detachmentId: string; name: string }
export type AssignedStoresResult = { ok: true; stores: AssignedStore[] } | { ok: false }
export type AssignmentRow = { detachment_id: string; detachments: { id: string; name: string | null; end_date: string | null } | null }

/** Pure. Orphans out, one entry per detachment (the table has a row per shift), ended-before-the-day out, stable name order. */
export function pickAssignedStores(rows: AssignmentRow[], workDate: string): AssignedStore[] {
  const seen = new Map<string, AssignedStore>()
  for (const r of rows) {
    const d = r.detachments
    if (!d) continue
    if (d.end_date !== null && d.end_date < workDate) continue
    if (!seen.has(d.id)) seen.set(d.id, { detachmentId: d.id, name: d.name?.trim() || 'Unnamed store' })
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.detachmentId.localeCompare(b.detachmentId))
}

export async function loadAssignedStores(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  saEmployeeId: string,
  workDate: string,
): Promise<AssignedStoresResult> {
  try {
    const r = await admin
      .from('detachment_supervisors')
      .select('detachment_id, detachments!detachment_id(id, name, end_date)')
      .eq('employee_id', saEmployeeId)
      .eq('position', 'Security Assistant')
    if (readFailed(r) || !Array.isArray(r.data)) return { ok: false }
    const rows: AssignmentRow[] = (r.data as { detachment_id: string; detachments: unknown }[]).map((x) => ({
      detachment_id: x.detachment_id,
      detachments: (Array.isArray(x.detachments) ? x.detachments[0] : x.detachments) as AssignmentRow['detachments'] ?? null,
    }))
    return { ok: true, stores: pickAssignedStores(rows, workDate) }
  } catch {
    return { ok: false }
  }
}
