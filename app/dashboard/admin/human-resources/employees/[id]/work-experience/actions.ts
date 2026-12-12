// app/dashboard/admin/human-resources/employees/[id]/work-experience/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { uploadHrAttachment } from '@/lib/employee-profile/hr-attachments'

function str(fd: FormData, k: string): string | null {
  const v = fd.get(k)
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t === '' ? null : t
}

export async function createWorkExperience(
  formData: FormData,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit work experience records')
  if (!gate.ok) return gate

  const employeeId = str(formData, 'employee_id')
  const employerName = str(formData, 'employer_name')
  if (!employeeId) return { ok: false, error: 'Missing employee' }
  if (!employerName) return { ok: false, error: 'Employer name is required' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const insertRes = await (supabase as any)
    .from('employee_work_experience')
    .insert({
      employee_id: employeeId,
      employer_name: employerName,
      position_title: str(formData, 'position_title'),
      location: str(formData, 'location'),
      start_date: str(formData, 'start_date'),
      end_date: str(formData, 'end_date'),
      is_security_related: formData.get('is_security_related') === 'on',
      reason_for_leaving: str(formData, 'reason_for_leaving'),
      responsibilities: str(formData, 'responsibilities'),
      created_by: gate.access.userId,
    })
    .select('id')
    .single()
  if (insertRes.error) return { ok: false, error: insertRes.error.message }
  const recordId = String(insertRes.data.id)

  const file = formData.get('attachment')
  if (file instanceof File && file.size > 0) {
    const up = await uploadHrAttachment(supabase, 'work-experience', employeeId, recordId, file)
    if (!up.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employee_work_experience').delete().eq('id', recordId)
      return up
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updRes = await (supabase as any)
      .from('employee_work_experience').update({ attachment_url: up.path }).eq('id', recordId)
    if (updRes.error) return { ok: false, error: updRes.error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.work_experience.create,
    resourceType: 'employee_work_experience',
    resourceId: recordId,
    metadata: { employee_id: employeeId, employer_name: employerName },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id: recordId }
}

export async function deleteWorkExperience(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit work experience records')
  if (!gate.ok) return gate
  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('employee_work_experience').delete().eq('id', id)
  if (error) return { ok: false, error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.work_experience.delete,
    resourceType: 'employee_work_experience',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true }
}
