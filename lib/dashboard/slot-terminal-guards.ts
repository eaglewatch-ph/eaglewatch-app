// Shared reader for the "manpower slots naming guards who have left" anomaly.
//
// Two populations, both stale roster data the Manpower masterlist keeps
// rendering as if the guard were still deployable:
//   • LINKED rows — branch_guard_slots / temp_out_guards whose employee_id
//     points at a record now in a terminal status (resigned mid-roster and
//     nobody retyped the slot).
//   • TYPED-PHONE rows — unlinked rows whose typed phone belongs to a
//     terminal record and to nobody active (live 2026-08-25: "Sebami
//     Vosemi" resigned, "Vodidi, Cerase Somooc" dismissed, [name removed]
//     awol_permanent — the owner's "relievers are not matching correctly"
//     rows that can never link). A phone shared with any active employee is
//     ambiguous and deliberately not flagged.

import { loadSlotPhones, loadTempOutPhones, slotPhoneKey } from '@/lib/manpower/guard-phones'
import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { createAdminClient } from '@/lib/supabase/admin'
import { normalizePhone, slotPhoneOf, isLinkableStatus } from '@/lib/slot-linking/match-pure'

export interface SlotTerminalGuardRow {
  /** Stable per-row key for AnomalyItem ids. */
  rowKey: string
  detachmentId: string | null
  detachmentName: string | null
  clientName: string | null
  /** null = temp_out_guards row. */
  slotNumber: number | null
  kind: 'linked' | 'typed-phone'
  typedName: string | null
  employeeId: string
  employeeName: string | null
  employeeStatus: string
  guardCode: string | null
}

export interface PhoneOwner {
  id: string
  full_name: string | null
  status: string
  guard_code: string | null
}

/**
 * A typed phone identifies a departed guard only when every employee holding
 * that number is terminal — a number shared with anyone active is ambiguous
 * (family phones) and must not flag the row.
 */
export function soleTerminalOwner(owners: PhoneOwner[]): PhoneOwner | null {
  if (owners.length === 0) return null
  if (owners.some((o) => isLinkableStatus(o.status))) return null
  return owners[0]
}

interface EmbeddedEmployee { id: string; full_name: string | null; status: string; guard_code: string | null }
interface DetEmbed { id: string; name: string; clients: { name: string } | null }

export async function getSlotsNamingTerminalGuards(
  supabase: SupabaseClient,
): Promise<{ rows: SlotTerminalGuardRow[]; phonesFailed: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supa = supabase as any
  const TERMINAL = EMPLOYEE_INACTIVE_STATUSES as readonly string[]

  const [linkedSlotsRes, linkedTempRes, unlinkedSlotsRes, unlinkedTempRes] = await Promise.all([
    supa.from('branch_guard_slots')
      .select('detachment_id, slot_number, guard_name, employees!employee_id!inner(id, full_name, status, guard_code), detachments!detachment_id(id, name, clients(name))')
      .in('employees.status', TERMINAL)
      .limit(500),
    supa.from('temp_out_guards')
      .select('id, detachment_id, guard_name, employees!employee_id!inner(id, full_name, status, guard_code), detachments(id, name, clients(name))')
      .in('employees.status', TERMINAL)
      .limit(500),
    // Phone columns are closed to the session client (migration F2): names here, phones merged from the gated RPCs below.
    supa.from('branch_guard_slots')
      .select('detachment_id, slot_number, guard_name, detachments!detachment_id(id, name, clients(name))')
      .is('employee_id', null)
      .limit(1000),
    supa.from('temp_out_guards')
      .select('id, detachment_id, guard_name, detachments(id, name, clients(name))')
      .is('employee_id', null)
      .limit(1000),
  ])
  // Phones are a signal for "typed row with no name": a failed read leaves them null (logged by the loader) rather than failing the card; the caller marks the result partial.
  const [slotPhoneLoad, tempPhoneLoad] = await Promise.all([loadSlotPhones(supa), loadTempOutPhones(supa)])
  const firstError = linkedSlotsRes.error ?? linkedTempRes.error ?? unlinkedSlotsRes.error ?? unlinkedTempRes.error
  if (firstError) throw firstError
  const slotPhone = (s: { detachment_id: string; slot_number: number }) => slotPhoneLoad.phones.get(slotPhoneKey(s.detachment_id, s.slot_number)) ?? null
  const tempPhone = (t: { id: string }) => tempPhoneLoad.phones.get(t.id) ?? null

  const rows: SlotTerminalGuardRow[] = []
  const pushLinked = (
    rowKey: string, det: DetEmbed | null, slotNumber: number | null,
    typedName: string | null, emp: EmbeddedEmployee,
  ) => {
    rows.push({
      rowKey,
      detachmentId: det?.id ?? null,
      detachmentName: det?.name ?? null,
      clientName: det?.clients?.name ?? null,
      slotNumber,
      kind: 'linked',
      typedName,
      employeeId: emp.id,
      employeeName: emp.full_name,
      employeeStatus: emp.status,
      guardCode: emp.guard_code,
    })
  }

  type LinkedSlotRow = { detachment_id: string; slot_number: number; guard_name: string | null; employees: EmbeddedEmployee; detachments: DetEmbed | null }
  for (const s of (linkedSlotsRes.data ?? []) as LinkedSlotRow[]) {
    pushLinked(`slot:${s.detachment_id}:${s.slot_number}`, s.detachments, s.slot_number, s.guard_name, s.employees)
  }
  type LinkedTempRow = { id: string; detachment_id: string | null; guard_name: string | null; employees: EmbeddedEmployee; detachments: DetEmbed | null }
  for (const t of (linkedTempRes.data ?? []) as LinkedTempRow[]) {
    pushLinked(`temp:${t.id}`, t.detachments, null, t.guard_name, t.employees)
  }

  // ── typed-phone rows ─────────────────────────────────────────────────────
  type UnlinkedRow = {
    detachment_id: string | null; slot_number?: number; id?: string
    guard_name: string | null; detachments: DetEmbed | null
  }
  const unlinked: { row: UnlinkedRow; rowKey: string; phone: string }[] = []
  for (const s of (unlinkedSlotsRes.data ?? []) as UnlinkedRow[]) {
    const phone = slotPhoneOf({ guardName: s.guard_name, guardPhone: slotPhone(s as { detachment_id: string; slot_number: number }), detachmentId: null })
    if (phone) unlinked.push({ row: s, rowKey: `slot:${s.detachment_id}:${s.slot_number}`, phone })
  }
  for (const t of (unlinkedTempRes.data ?? []) as UnlinkedRow[]) {
    const phone = slotPhoneOf({ guardName: t.guard_name, guardPhone: tempPhone(t as { id: string }), detachmentId: null })
    if (phone) unlinked.push({ row: t, rowKey: `temp:${t.id}`, phone })
  }

  const phones = Array.from(new Set(unlinked.map((u) => u.phone))).slice(0, 50)
  if (phones.length > 0) {
    // This is a lookup BY phone number, so contact_number is both the filter
    // and the payload — and a WHERE on a closed column 42501s exactly like a
    // SELECT of one. The employees column grant closes it to every signed-in
    // user, so this query alone runs as the service role; the caller is the
    // admin dashboard's anomalies card, behind requireAdmin().
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data: ownerRows, error } = await admin
      // pii-read: service-role — requireAdmin() in admin/layout.tsx (anomalies card)
      .from('employees')
      .select('id, full_name, status, guard_code, contact_number')
      .or(phones.map((p) => `contact_number.ilike.%${p}`).join(','))
      .limit(500)
    if (error) throw error
    const ownersByPhone = new Map<string, PhoneOwner[]>()
    for (const o of (ownerRows ?? []) as (PhoneOwner & { contact_number: string | null })[]) {
      const p = normalizePhone(o.contact_number)
      if (!p) continue
      if (!ownersByPhone.has(p)) ownersByPhone.set(p, [])
      ownersByPhone.get(p)!.push(o)
    }
    for (const u of unlinked) {
      const gone = soleTerminalOwner(ownersByPhone.get(u.phone) ?? [])
      if (!gone) continue
      rows.push({
        rowKey: u.rowKey,
        detachmentId: u.row.detachments?.id ?? u.row.detachment_id ?? null,
        detachmentName: u.row.detachments?.name ?? null,
        clientName: u.row.detachments?.clients?.name ?? null,
        slotNumber: u.row.slot_number ?? null,
        kind: 'typed-phone',
        typedName: u.row.guard_name,
        employeeId: gone.id,
        employeeName: gone.full_name,
        employeeStatus: gone.status,
        guardCode: gone.guard_code,
      })
    }
  }

  return { rows, phonesFailed: slotPhoneLoad.failed || tempPhoneLoad.failed }
}
