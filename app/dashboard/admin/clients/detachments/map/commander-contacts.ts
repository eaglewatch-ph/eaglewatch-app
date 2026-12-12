import 'server-only'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'

/**
 * Re-fill `dc_contact` on rows produced by `rawDetachmentToMapRow`.
 *
 * `contact_number` was dropped from the shared `loadFilteredDetachmentBase`
 * embed — the employees column grant closes it to every signed-in user — so
 * EVERY consumer of that loader has to put it back, or the field is silently
 * always null. It is a shared helper rather than an inline block for exactly
 * that reason: the map pin popup and the critically-short CSV call-list both
 * need it, and the CSV shipped empty when only the map re-filled it.
 *
 * It lives HERE and not in map-actions.ts because that file is `'use server'`
 * — every export there is its own POST endpoint and needs its own
 * authorization gate (`npm run lint:authz`). This helper deliberately has no
 * gate: it is an internal enrichment step, and its callers are the gated
 * actions. A plain server-only module is the right home for it.
 *
 * Mutates in place and returns nothing, so it drops straight into a
 * `Promise.all` alongside the other row enrichments.
 *
 * @param gate the authorization check the CALLER already passed, for review
 */
export async function fillCommanderContacts(
  rows: { dc_employee_id: string | null; dc_contact: string | null }[],
  gate: string,
): Promise<void> {
  const byEmp = await loadEmployeePii(rows.map((r) => r.dc_employee_id), ['contact_number'], gate)
  for (const r of rows) {
    if (r.dc_employee_id) r.dc_contact = byEmp.get(r.dc_employee_id)?.contact_number ?? null
  }
}
