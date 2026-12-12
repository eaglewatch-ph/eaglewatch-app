// Server-only: the address loader every upload surface calls behind ITS OWN gate (guard: own row; supervisor: detachment scope; HR: section edit).
// Takes the service-role client as a parameter (not 'use server' on purpose: an exported function here must never become a remotely callable action).
// The uploader sees the FULL address on file only for an address document (NBI / barangay / police clearance, LESP licence); any other key returns
// null WITHOUT reading. No address text is ever logged: failures log a constant message only.
import 'server-only'
import { ADDRESS_LOAD_FAILED, hasAnyAddressText, isAddressDoc, normalizeAddress, type RenewalAddressInfo } from '@/lib/doc201/renewal-address'
import { addressSnapshot, NOT_IN_DETACHMENT_SCOPE, readScopedGateRow } from '@/lib/doc201/renewal-address-server'
import { UUID_RE } from '@/lib/doc201/copy-messages'
import { loadCityOptionsForSession } from '@/lib/option-lists/load'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export type AddressLoadResult = { ok: true; data: RenewalAddressInfo | null } | { error: string }

export async function loadAddressForUpload(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  employeeId: string,
  docKey: string,
  authorize: (emp: { id: string; detachment_id: string | null }) => { ok: true } | { error: string },
  gate: string,
  /** A supervisor caller: the guard's row, address and this user's scope over its detachment come from ONE database statement (doc201_employee_gate_for_user). */
  supervisorUserId?: string,
): Promise<AddressLoadResult> {
  if (typeof docKey !== 'string' || !isAddressDoc(docKey)) return { ok: true, data: null }
  if (typeof employeeId !== 'string' || !UUID_RE.test(employeeId)) return { error: 'Guard not found.' }
  // ONE row read carries the gate fields AND the address, and the caller authorizes THAT row: no write can land between the scope check and the
  // address read (a transfer plus an address change would otherwise hand the new address to the former supervisor). The row is not returned as is.
  let emp: { id: string; detachment_id: string | null; status: string; street?: string | null; barangay?: string | null; city?: string | null; province?: string | null } | null
  if (supervisorUserId) {
    const g = await readScopedGateRow(admin, employeeId, supervisorUserId, true)
    if (!g.read) { console.error('[doc201] upload address employee read failed'); return { error: ADDRESS_LOAD_FAILED } }
    if (g.row && !g.row.in_scope) return { error: NOT_IN_DETACHMENT_SCOPE }
    emp = g.row
  } else {
    // pii-read: service-role — the surface's own authorize() runs on this very row before any address leaves (not the lib/employees/pii-lookup helper: it cannot return the gate columns).
    const r = await admin.from('employees').select('id, detachment_id, status, street, barangay, city, province').eq('id', employeeId).maybeSingle()
    if (r.error) { console.error('[doc201] upload address employee read failed', { code: r.error.code }); return { error: ADDRESS_LOAD_FAILED } }
    emp = r.data
  }
  if (!emp) return { error: 'Guard not found.' }
  const authz = authorize(emp)
  if ('error' in authz) return { error: authz.error }
  // The submit core refuses a resigned / dismissed guard; the loader never shows that home address either (after authorize: a supervisor
  // outside the scope learns nothing about the guard's status).
  if ((EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(emp.status)) return { error: 'This guard is no longer active.' }
  try {
    const onFile = normalizeAddress(emp)
    // The managed city list is readable by every active signed-in user (RLS), so the session client serves all three surfaces; a failure only
    // drops the suggestions (the city stays free text).
    let cities: string[] = []
    try { cities = (await loadCityOptionsForSession()).map((c) => c.label) } catch { console.error('[doc201] upload city list read failed') }
    return { ok: true, data: { address: hasAnyAddressText(onFile) ? onFile : null, snapshot: addressSnapshot(employeeId, onFile), cities } }
  } catch {
    console.error('[doc201] upload address read failed')
    return { error: ADDRESS_LOAD_FAILED }
  }
}
