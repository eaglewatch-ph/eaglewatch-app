// Server-only half of the renewal address check (the pure half is renewal-address.ts).
import 'server-only'
import { createHash } from 'node:crypto'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { normalizeAddress, type HomeAddress } from '@/lib/doc201/renewal-address'

/** Stale-snapshot hash of an employee's address on file: sha256 hex of the JSON [employeeId, street, barangay, city, province] after
 *  normalizeAddress (a JSON array, so no joining character is ambiguous). Case is kept: a respelled address is a changed address.
 *  The hash is stored (address_on_file_hash) and compared; the address itself is never part of it in readable form. */
export function addressSnapshot(employeeId: string, address: Parameters<typeof normalizeAddress>[0]): string {
  const a = normalizeAddress(address)
  return createHash('sha256').update(JSON.stringify([employeeId, a.street, a.barangay, a.city, a.province])).digest('hex')
}

/** The employee's address on file (normalized: the form the database compares), or null when there is no such employee row. Service-role read: the
 *  CALLER must have passed its own gate (`gate` names it, as for every loadEmployeePii call). A read failure throws; callers fail closed. */
export async function loadAddressOnFile(employeeId: string, gate: string): Promise<HomeAddress | null> {
  const rows = await loadEmployeePii([employeeId], ['street', 'barangay', 'city', 'province'] as const, gate)
  const row = rows.get(employeeId)
  return row ? normalizeAddress(row) : null
}

export const NOT_IN_DETACHMENT_SCOPE = 'This guard is not in your detachment scope.'

/** A guard's gate row read together with the supervisor's scope over it (ONE database statement: doc201_employee_gate_for_user). The address columns
 *  are null unless the supervisor is in scope AND the caller asked for them. `row` is null when there is no such guard; `read: false` is a failed read. */
export type ScopedGateRow = {
  id: string; full_name: string; detachment_id: string | null; status: string; in_scope: boolean
  street: string | null; barangay: string | null; city: string | null; province: string | null
}
export async function readScopedGateRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any, employeeId: string, userId: string, withAddress: boolean,
): Promise<{ read: true; row: ScopedGateRow | null } | { read: false }> {
  try {
    const { data, error } = await admin.rpc('doc201_employee_gate_for_user', { p_employee: employeeId, p_user: userId, p_with_address: withAddress })
    if (error) return { read: false }
    return { read: true, row: (Array.isArray(data) ? data[0] : data) ?? null }
  } catch { return { read: false } }
}
