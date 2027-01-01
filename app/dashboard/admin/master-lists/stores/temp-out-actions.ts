'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { TERRITORIES_PATHS } from '@/lib/sa-territories/clients'

const REVALIDATE_PATHS = [
  '/dashboard/admin/master-lists/stores',
  '/dashboard/reports/securityassistant/mcdonalds/manpower',
  '/dashboard/reports/securityassistant/planet-sports/manpower',
  // Territories lists each store's guards too: without these, Back from Manpower shows the old ones.
  ...TERRITORIES_PATHS,
]
function revalidateAll() {
  for (const p of REVALIDATE_PATHS) revalidatePath(p)
}

const GONE_OR_FORBIDDEN = 'That temp-out entry was removed or you no longer have access — refresh the page.'

// When an employee is picked, the canonical record wins over the typed text —
// same behavior as saveSlot. Terminal records are refused (owner decision).
async function resolveEmployee(
  supabase: Awaited<ReturnType<typeof createClient>>,
  employeeId: string | null,
  guardName: string,
  guardPhone: string | null | undefined,
): Promise<{ employeeId: string | null; name: string; phone: string | null | undefined }> {
  // phone: undefined = keep the stored phone (the caller could not read it); null = clear; string = new value.
  if (!employeeId) return { employeeId: null, name: guardName.trim(), phone: guardPhone === undefined ? undefined : guardPhone?.trim() || null }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('employees')
    .select('full_name, status')
    .eq('id', employeeId)
    .maybeSingle()
  // A failed read is not "terminated or missing": say so, so the user retries instead of picking another record.
  if (error) throw new Error('Could not check the employee record — try again.')
  const emp = data as { full_name: string | null; status: string } | null
  if (!emp || isPermanentOutStatus(emp.status)) {
    throw new Error('This employee record is terminated or missing — pick another record.')
  }
  // contact_number is closed to `authenticated` by the employees column
  // grant — both callers gate with requireAdminSectionEdit('master-lists') above.
  const phone = (await loadOneEmployeePii(
    employeeId,
    ['contact_number'],
    "requireAdminSectionEdit('master-lists') in the resolveEmployee caller",
  ))?.contact_number ?? null
  return { employeeId, name: emp.full_name ?? guardName.trim(), phone }
}

export async function addTempOut(
  detachmentId: string | null,
  guardName: string,
  guardPhone: string | null,
  reason: string | null,
  startDate: string | null,
  endDate: string | null,
  employeeId?: string | null,
): Promise<void> {
  await requireSaOrAdmin()
  // requireAdminSectionEdit, not requireSectionEdit: the write policies on
  // `temp_out_guards` are admin-only at the RLS layer, and requireSectionEdit
  // deliberately passes non-admins through. Without this an SA clears both
  // gates, RLS refuses the write, and revalidateAll() still runs — a silent
  // false success instead of an honest refusal.
  const gate = await requireAdminSectionEdit('master-lists', 'add a temp-out guard')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const resolved = await resolveEmployee(supabase, employeeId ?? null, guardName, guardPhone)
  // supabase-js resolves with { error } instead of throwing: read it, or a refused insert looks like success.
  const { error } = await supabase.from('temp_out_guards').insert({
    detachment_id: detachmentId || null,
    guard_name: resolved.name,
    guard_phone: resolved.phone ?? null,
    employee_id: resolved.employeeId,
    reason: reason?.trim() || null,
    start_date: startDate?.trim() || null,
    end_date: endDate?.trim() || null,
  } as never)
  if (error) throw new Error('Could not add the temp-out entry — try again.')
  revalidateAll()
}

export async function updateTempOut(
  id: string,
  guardName: string,
  /** undefined = keep the stored phone (it is unreadable to the page that sent this), null / '' = clear, string = set. */
  guardPhone: string | null | undefined,
  reason: string | null,
  startDate: string | null,
  endDate: string | null,
  employeeId?: string | null,
): Promise<void> {
  await requireSaOrAdmin()
  // requireAdminSectionEdit, not requireSectionEdit: the write policies on
  // `temp_out_guards` are admin-only at the RLS layer, and requireSectionEdit
  // deliberately passes non-admins through. Without this an SA clears both
  // gates, RLS refuses the write, and revalidateAll() still runs — a silent
  // false success instead of an honest refusal.
  const gate = await requireAdminSectionEdit('master-lists', 'edit a temp-out guard')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const resolved = await resolveEmployee(supabase, employeeId ?? null, guardName, guardPhone)
  // .select('id') returns the rows that changed: RLS hides a row it refuses (0 rows, no error), so 0 rows is a refusal too.
  const { data: updated, error } = await supabase.from('temp_out_guards').update({
    guard_name: resolved.name,
    // JSON.stringify drops an undefined key, so a keep leaves guard_phone out of the UPDATE entirely.
    ...(resolved.phone === undefined ? {} : { guard_phone: resolved.phone }),
    employee_id: resolved.employeeId,
    reason: reason?.trim() || null,
    start_date: startDate?.trim() || null,
    end_date: endDate?.trim() || null,
  } as never).eq('id', id).select('id')
  if (error) throw new Error('Could not save the temp-out entry — try again.')
  if (!updated || updated.length === 0) throw new Error(GONE_OR_FORBIDDEN)
  revalidateAll()
}

export async function deleteTempOut(id: string): Promise<void> {
  await requireSaOrAdmin()
  // requireAdminSectionEdit, not requireSectionEdit: the write policies on
  // `temp_out_guards` are admin-only at the RLS layer, and requireSectionEdit
  // deliberately passes non-admins through. Without this an SA clears both
  // gates, RLS refuses the write, and revalidateAll() still runs — a silent
  // false success instead of an honest refusal.
  const gate = await requireAdminSectionEdit('master-lists', 'delete a temp-out guard')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  // supabase-js resolves with { error } instead of throwing: read it, or a refused delete looks like success.
  const { data: deleted, error } = await supabase.from('temp_out_guards').delete().eq('id', id).select('id')
  if (error) throw new Error('Could not delete the temp-out entry — try again.')
  // RLS hides a row it refuses (0 rows, no error): that is not a delete.
  if (!deleted || deleted.length === 0) throw new Error(GONE_OR_FORBIDDEN)
  revalidateAll()
}
