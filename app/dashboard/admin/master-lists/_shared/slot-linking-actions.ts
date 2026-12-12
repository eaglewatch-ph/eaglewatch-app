'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionEdit, requireSectionView, assertSectionView } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadUnlinkedWorklist, type WorklistRow } from '@/lib/slot-linking/load'
import { saveSlot } from './slot-actions'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'

const PATHS = [
  '/dashboard/admin/master-lists/stores',
  '/dashboard/reports/securityassistant/mcdonalds/manpower',
  '/dashboard/reports/securityassistant/planet-sports/manpower',
]

// The panel is admin-only (embedded in the admin masterlist). Since #918 the
// master-lists section carries the classification axis too, so every WRITE
// pairs this role gate with requireSectionEdit('master-lists') — same pairing
// as the sibling slot-actions.ts writes. Reads (loadWorklist) stay role-only.
async function adminGate() {
  const access = await requireSaOrAdmin()
  if (!access.isAdmin) throw new Error('Forbidden: admins only.')
  return access
}

async function writeGate() {
  const access = await adminGate()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  return access
}

/**
 * Repaint the manpower surfaces after a RUN of links.
 *
 * The link actions below deliberately skip their own `revalidatePath` (see
 * `SaveSlotOptions.revalidate`): revalidating the page you are standing on
 * makes Next re-render the entire route tree and ship it back inside the
 * action response, so a 60-row worklist session was paying ~60 full renders of
 * a 223-branch page. The panel keeps its own count and drops linked rows
 * locally, so it can call this ONCE when the clicking stops — this action's own
 * revalidation is what streams the fresh grid back.
 *
 * Read-shaped (it mutates no rows), so it carries the same role gate the
 * worklist reader does.
 */
export async function revalidateManpowerPaths(): Promise<void> {
  await adminGate()
  await assertSectionView('master-lists')
  PATHS.forEach((p) => revalidatePath(p))
}

export async function loadWorklist(): Promise<{ ok: true; rows: WorklistRow[] } | { error: string }> {
  try {
    await adminGate()
    const view = await requireSectionView('master-lists')
    if (!view.ok) return { error: view.error }
    const supabase = await createClient()
    const rows = await loadUnlinkedWorklist(supabase)
    return { ok: true, rows }
  } catch {
    return { error: 'Could not load the worklist. Reload and try again.' }
  }
}

// No phone here: the phone columns are closed to the session client (migration F2). The compare-and-swap inside
// set_guard_slot is what checks the typed identity, phone included.
interface SlotRead { employee_id: string | null; guard_name: string | null }

/** Reads the slot as it is NOW (only to refuse an absent / already-linked slot early). */
async function readSlotIdentity(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string,
  slotNumber: number,
): Promise<{ row: SlotRead | null } | { failed: true }> {
  const { data, error } = await supabase
    .from('branch_guard_slots')
    .select('employee_id, guard_name')
    .eq('detachment_id', detachmentId)
    .eq('slot_number', slotNumber)
    .maybeSingle()
  if (error) return { failed: true }
  return { row: (data as SlotRead | null) ?? null }
}

interface EmployeeCheck { full_name: string | null; contact_number: string | null; status: string }

async function checkLinkable(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employeeId: string,
): Promise<{ emp: EmployeeCheck } | { error: string }> {
  const { data } = await supabase
    .from('employees')
    .select('full_name, status')
    .eq('id', employeeId)
    .maybeSingle()
  const emp = data as Omit<EmployeeCheck, 'contact_number'> | null
  if (!emp) return { error: 'Employee not found.' }
  if (isPermanentOutStatus(emp.status)) {
    // Owner decision 2026-08-24: linking to the 5 terminal statuses is BLOCKED.
    return { error: 'This employee record is terminated — clear the slot or pick another record.' }
  }
  // contact_number is closed to `authenticated` by the employees column
  // grant — every caller of checkLinkable already passed writeGate() above.
  const contact_number = (await loadOneEmployeePii(
    employeeId,
    ['contact_number'],
    'writeGate() in the checkLinkable caller',
  ))?.contact_number ?? null
  return { emp: { ...emp, contact_number } }
}

/** The typed guard the worklist row showed (raw stored values: a NULL name stays null). */
export interface TypedIdentity { name: string | null; phone: string | null }

export async function linkSlot(
  detachmentId: string,
  slotNumber: number,
  employeeId: string,
  expected: TypedIdentity,
): Promise<{ ok?: true; error?: string }> {
  const access = await writeGate()
  const limit = await gate('slot_link', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'branch_guard_slots',
    resourceId: `${detachmentId}:${slotNumber}`,
  })
  if (!limit.allowed) return rateLimitError(limit, 'slot_link')
  const supabase = await createClient()
  const check = await checkLinkable(supabase, employeeId)
  if ('error' in check) return { error: check.error }
  const current = await readSlotIdentity(supabase, detachmentId, slotNumber)
  if ('failed' in current) return { error: 'Could not check the slot — try again.' }
  // The worklist row is unlinked typed text: a slot that is gone or has been linked since is reported, never written
  // over (the same check linkOne makes below).
  if (!current.row || current.row.employee_id) return { error: 'This slot changed since it was loaded — refresh and try again.' }
  // The expectation is the identity the admin SAW (the worklist row), not the read above: a slot someone else retyped
  // to another unlinked guard since is reported ('stale'), never overwritten.
  // saveSlot pulls the canonical name/phone and writes the slot with its
  // guard_slot_history row in one database call. Never touches guard_code.
  // Revalidation is deferred to revalidateManpowerPaths() — the panel fires it
  // once the clicking stops.
  const saved = await saveSlot(detachmentId, slotNumber, null, null, employeeId, {
    revalidate: false,
    expect: { ...expected, employeeId: null },
  })
  if (saved.status === 'rate_limited') return { error: saved.message }
  if (saved.status === 'stale') return { error: 'This slot changed since it was loaded — refresh and try again.' }
  return { ok: true }
}

export interface BulkPair { detachmentId: string; slotNumber: number; employeeId: string; expected: TypedIdentity }

export async function linkSlotsBulk(
  pairs: BulkPair[],
): Promise<{ ok: true; linked: number; skipped: number } | { error: string; retryAfter?: number }> {
  const access = await writeGate()
  const limit = await gate('slot_link', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'branch_guard_slots',
    resourceId: `bulk:${pairs.length}`,
  })
  if (!limit.allowed) return rateLimitError(limit, 'slot_link')
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supa = supabase as any

  // Each pair is ~6 sequential Supabase round-trips (re-verify slot, check
  // employee, then saveSlot's one write call). Run a small
  // window of them concurrently instead of strictly one-at-a-time — 58 pairs
  // serially was ~350 round-trips nose-to-tail, slow enough to look hung and to
  // flirt with the function timeout. Kept low so a bulk click can't saturate
  // the connection pool for everyone else on the instance.
  const CONCURRENCY = 5

  async function linkOne(p: BulkPair): Promise<boolean> {
    try {
      // Re-verify per pair: slot must still be unlinked (another admin/SA may
      // have raced us) and the employee must still be linkable.
      const current = await readSlotIdentity(supa, p.detachmentId, p.slotNumber)
      if ('failed' in current || !current.row || current.row.employee_id) return false
      const check = await checkLinkable(supa, p.employeeId)
      if ('error' in check) return false
      // The identity the admin saw (the worklist row) is the expectation: a slot that changed since comes back 'stale' (skipped).
      const { status } = await saveSlot(p.detachmentId, p.slotNumber, null, null, p.employeeId, {
        revalidate: false,
        expect: { ...p.expected, employeeId: null },
      })
      return status === 'saved'
    } catch {
      return false
    }
  }

  let linked = 0
  let skipped = 0
  for (let i = 0; i < pairs.length; i += CONCURRENCY) {
    const results = await Promise.all(pairs.slice(i, i + CONCURRENCY).map(linkOne))
    for (const ok of results) ok ? linked++ : skipped++
  }
  return { ok: true, linked, skipped }
}

export async function linkTempOut(
  tempOutId: string,
  employeeId: string,
  expected: TypedIdentity,
): Promise<{ ok?: true; error?: string }> {
  const access = await writeGate()
  const limit = await gate('slot_link', `user:${access.userId}`, {
    userId: access.userId,
    resourceType: 'temp_out_guards',
    resourceId: tempOutId,
  })
  if (!limit.allowed) return rateLimitError(limit, 'slot_link')
  const supabase = await createClient()
  const check = await checkLinkable(supabase, employeeId)
  if ('error' in check) return { error: check.error }
  // Only the row the admin saw: still unlinked and still that typed name / phone. One database call locks the row and
  // compares name + phone (the phone through the gated reader: a `WHERE guard_phone = …` needs column SELECT, which
  // authenticated no longer has); anything else answers 'stale'. A row the caller can see but not change raises 42501.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('link_temp_out_guard', {
    p_id: tempOutId,
    p_employee_id: employeeId,
    p_name: check.emp.full_name,
    p_phone: check.emp.contact_number,
    p_exp_name: expected.name,
    p_exp_phone: expected.phone,
  })
  if (error) {
    if (error.code === '42501') return { error: 'This temp-out entry is no longer yours to edit — refresh and try again.' }
    return { error: 'Could not link the guard to the temp-out entry — try again.' }
  }
  if (data !== 'linked') {
    return { error: 'This temp-out entry changed or is no longer yours to edit — refresh and try again.' }
  }
  // Deferred to revalidateManpowerPaths(), same as linkSlot above.
  return { ok: true }
}
