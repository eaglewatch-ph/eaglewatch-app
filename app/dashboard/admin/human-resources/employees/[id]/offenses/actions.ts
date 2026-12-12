'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'

const VALID_KINDS = new Set(['offense', 'warning'])

type ActionResult = { ok: true; id: string } | { ok: false; error: string }

/**
 * Write gate for employee offenses/warnings. Admin/HR maintains; supervisors
 * are view-only (spec). `requireAdminSectionEdit` covers both layers:
 *   1. Admin-only — the DB write policy on `employee_offenses` is admin-only,
 *      so non-admins get an honest "Only admins can ..." instead of reaching
 *      the query and failing at RLS with a misleading save error.
 *   2. requireSectionEdit('human-resources') — narrows admins by classification
 *      (an admin with an HR-write restriction is blocked).
 */
async function writeGate(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'record employee offenses')
  if (!gate.ok) return gate
  return { ok: true, userId: gate.access.userId }
}

function dateOrNull(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? '').trim()
  return s || null
}

function checkboxOn(v: FormDataEntryValue | null): boolean {
  const s = String(v ?? '')
  return s === 'on' || s === 'true' || s === '1'
}

export async function createEmployeeOffense(formData: FormData): Promise<ActionResult> {
  const gate = await writeGate()
  if (!gate.ok) return gate

  const employeeId = String(formData.get('employee_id') ?? '')
  const kind = String(formData.get('kind') ?? '')
  const deviation = String(formData.get('deviation') ?? '').trim()
  if (!employeeId) return { ok: false, error: 'Missing employee_id' }
  if (!VALID_KINDS.has(kind)) return { ok: false, error: 'Invalid kind' }
  if (!deviation) return { ok: false, error: 'Offense/warning name is required' }

  const detachmentId = String(formData.get('detachment_id') ?? '').trim() || null
  const detachmentName = String(formData.get('detachment_name') ?? '').trim() || null
  // Date Served only applies to offenses (warnings never carry one).
  const dateServed = kind === 'offense' ? dateOrNull(formData.get('date_served')) : null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = await createClient()
  const { data, error } = await supabase
    .from('employee_offenses')
    .insert({
      employee_id: employeeId,
      kind,
      date_reported: dateOrNull(formData.get('date_reported')),
      deviation,
      detachment_id: detachmentId,
      detachment_name: detachmentName,
      date_served: dateServed,
      is_past_employment: checkboxOn(formData.get('is_past_employment')),
      remarks: String(formData.get('remarks') ?? '').trim() || null,
      created_by: gate.userId,
    })
    .select('id')
    .single()
  if (error) return { ok: false, error: error.message }
  const id = String(data.id)

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee_offense.create,
    resourceType: 'employee_offenses',
    resourceId: id,
    metadata: { employee_id: employeeId, kind, deviation },
  })
  // OffenseForm only pushes on success; on Next 16 Back/Forward stay stale unless the
  // action revalidated, so revalidate here (OffenseForm does not also refresh).
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id }
}

export async function updateEmployeeOffense(formData: FormData): Promise<ActionResult> {
  const gate = await writeGate()
  if (!gate.ok) return gate

  const id = String(formData.get('id') ?? '')
  const employeeId = String(formData.get('employee_id') ?? '')
  const kind = String(formData.get('kind') ?? '')
  const deviation = String(formData.get('deviation') ?? '').trim()
  if (!id) return { ok: false, error: 'Missing id' }
  if (!employeeId) return { ok: false, error: 'Missing employee_id' }
  if (!VALID_KINDS.has(kind)) return { ok: false, error: 'Invalid kind' }
  if (!deviation) return { ok: false, error: 'Offense/warning name is required' }

  const dateServed = kind === 'offense' ? dateOrNull(formData.get('date_served')) : null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = await createClient()
  const { error } = await supabase
    .from('employee_offenses')
    .update({
      kind,
      date_reported: dateOrNull(formData.get('date_reported')),
      deviation,
      detachment_id: String(formData.get('detachment_id') ?? '').trim() || null,
      detachment_name: String(formData.get('detachment_name') ?? '').trim() || null,
      date_served: dateServed,
      is_past_employment: checkboxOn(formData.get('is_past_employment')),
      remarks: String(formData.get('remarks') ?? '').trim() || null,
      updated_at: new Date().toISOString(),
      updated_by: gate.userId,
    })
    .eq('id', id)
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee_offense.update,
    resourceType: 'employee_offenses',
    resourceId: id,
    metadata: { employee_id: employeeId, kind, deviation },
  })
  // OffenseForm only pushes on success; revalidate keeps Back/Forward fresh on Next 16.
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id }
}

export async function deleteEmployeeOffense(formData: FormData): Promise<ActionResult> {
  const gate = await writeGate()
  if (!gate.ok) return gate

  const id = String(formData.get('id') ?? '')
  const employeeId = String(formData.get('employee_id') ?? '')
  if (!id) return { ok: false, error: 'Missing id' }
  if (!employeeId) return { ok: false, error: 'Missing employee_id' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = await createClient()
  const { error } = await supabase.from('employee_offenses').delete().eq('id', id)
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee_offense.delete,
    resourceType: 'employee_offenses',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id }
}
