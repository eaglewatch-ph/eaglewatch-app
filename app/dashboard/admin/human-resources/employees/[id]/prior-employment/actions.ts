// app/dashboard/admin/human-resources/employees/[id]/prior-employment/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'

/** Catch-all per-user rate limit for these low-volume admin CRUD actions. */
async function checkRate(userId: string): Promise<string | null> {
  const rl = await rateGate('default_server_action', `user:${userId}`, {
    userId,
    resourceType: 'employee_prior_employment',
  })
  return rl.allowed ? null : rateLimitError(rl, 'default_server_action').message
}

function str(fd: FormData, k: string): string | null {
  const v = fd.get(k)
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t === '' ? null : t
}

/** Both dates optional on a row; when both present they must be ordered
 *  (friendly pre-check for the DB prior_employment_dates_sane CHECK). */
function readDates(fd: FormData): { start: string | null; end: string | null; error?: string } {
  const start = str(fd, 'start_date')
  const end = str(fd, 'end_date')
  if (start && end && end < start) {
    return { start, end, error: 'End date must be on or after the start date' }
  }
  return { start, end }
}

function revalidateEmployee(employeeId: string) {
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}/edit`)
}

export async function createPriorEmployment(
  formData: FormData,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit prior employment records')
  if (!gate.ok) return gate
  const rateMsg = await checkRate(gate.access.userId)
  if (rateMsg) return { ok: false, error: rateMsg }

  const employeeId = str(formData, 'employee_id')
  const employerName = str(formData, 'employer_name')
  if (!employeeId) return { ok: false, error: 'Missing employee' }
  if (!employerName) return { ok: false, error: 'Employer name is required' }
  const dates = readDates(formData)
  if (dates.error) return { ok: false, error: dates.error }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const insertRes = await (supabase as any)
    .from('employee_prior_employment')
    .insert({
      employee_id: employeeId,
      employer_name: employerName,
      position: str(formData, 'position'),
      start_date: dates.start,
      end_date: dates.end,
      is_security_role: formData.get('is_security_role') === 'on',
      notes: str(formData, 'notes'),
      created_by: gate.access.userId,
      updated_by: gate.access.userId,
    })
    .select('id')
    .single()
  if (insertRes.error) {
    console.error('[prior-employment] insert failed', insertRes.error)
    return { ok: false, error: 'Could not save the record. Please try again.' }
  }
  const recordId = String(insertRes.data.id)

  await logAuditEvent({
    action: AUDIT_ACTIONS.prior_employment.create,
    resourceType: 'employee_prior_employment',
    resourceId: recordId,
    metadata: { employee_id: employeeId, employer_name: employerName },
  })
  revalidateEmployee(employeeId)
  return { ok: true, id: recordId }
}

export async function updatePriorEmployment(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit prior employment records')
  if (!gate.ok) return gate
  const rateMsg = await checkRate(gate.access.userId)
  if (rateMsg) return { ok: false, error: rateMsg }

  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  const employerName = str(formData, 'employer_name')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  if (!employerName) return { ok: false, error: 'Employer name is required' }
  const dates = readDates(formData)
  if (dates.error) return { ok: false, error: dates.error }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: updatedRows, error } = await (supabase as any)
    .from('employee_prior_employment')
    .update({
      employer_name: employerName,
      position: str(formData, 'position'),
      start_date: dates.start,
      end_date: dates.end,
      is_security_role: formData.get('is_security_role') === 'on',
      notes: str(formData, 'notes'),
      updated_at: new Date().toISOString(),
      updated_by: gate.access.userId,
    })
    .eq('id', id)
    .eq('employee_id', employeeId)
    .select('id')
  if (error) {
    console.error('[prior-employment] update failed', error)
    return { ok: false, error: 'Could not update the record. Please try again.' }
  }
  if (!updatedRows || updatedRows.length === 0) {
    return { ok: false, error: 'Record not found — it may have been deleted by someone else. Refresh and try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.prior_employment.update,
    resourceType: 'employee_prior_employment',
    resourceId: id,
    metadata: { employee_id: employeeId, employer_name: employerName },
  })
  revalidateEmployee(employeeId)
  return { ok: true }
}

export async function deletePriorEmployment(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit prior employment records')
  if (!gate.ok) return gate
  const rateMsg = await checkRate(gate.access.userId)
  if (rateMsg) return { ok: false, error: rateMsg }

  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: deletedRows, error } = await (supabase as any)
    .from('employee_prior_employment')
    .delete()
    .eq('id', id)
    .eq('employee_id', employeeId)
    .select('id')
  if (error) {
    console.error('[prior-employment] delete failed', error)
    return { ok: false, error: 'Could not delete the record. Please try again.' }
  }
  if (!deletedRows || deletedRows.length === 0) {
    return { ok: false, error: 'Record not found — it may have been deleted by someone else. Refresh and try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.prior_employment.delete,
    resourceType: 'employee_prior_employment',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidateEmployee(employeeId)
  return { ok: true }
}
