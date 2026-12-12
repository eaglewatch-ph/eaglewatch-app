// app/dashboard/admin/human-resources/employees/[id]/background-investigation/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { uploadHrAttachment } from '@/lib/employee-profile/hr-attachments'
import { parseCharacterReferences } from '@/lib/employee-profile/background-investigation'

function str(fd: FormData, k: string): string | null {
  const v = fd.get(k)
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t === '' ? null : t
}

const VALID_STATUS = new Set(['pending', 'in_progress', 'cleared', 'flagged'])

export async function createBackgroundInvestigation(
  formData: FormData,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit background investigations')
  if (!gate.ok) return gate

  const employeeId = str(formData, 'employee_id')
  if (!employeeId) return { ok: false, error: 'Missing employee' }
  const overallStatus = str(formData, 'overall_status') ?? 'pending'
  if (!VALID_STATUS.has(overallStatus)) return { ok: false, error: 'Invalid status' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const insertRes = await (supabase as any)
    .from('employee_background_investigations')
    .insert({
      employee_id: employeeId,
      nbi_clearance_date: str(formData, 'nbi_clearance_date'),
      nbi_clearance_number: str(formData, 'nbi_clearance_number'),
      nbi_expiry_date: str(formData, 'nbi_expiry_date'),
      police_clearance_date: str(formData, 'police_clearance_date'),
      police_clearance_number: str(formData, 'police_clearance_number'),
      barangay_clearance_date: str(formData, 'barangay_clearance_date'),
      drug_test_date: str(formData, 'drug_test_date'),
      drug_test_result: str(formData, 'drug_test_result'),
      neighborhood_check_done: formData.get('neighborhood_check_done') === 'on',
      neighborhood_findings: str(formData, 'neighborhood_findings'),
      character_references: parseCharacterReferences(str(formData, 'character_references') ?? ''),
      conducted_by: str(formData, 'conducted_by'),
      overall_status: overallStatus,
      findings_summary: str(formData, 'findings_summary'),
      completed_at: str(formData, 'completed_at'),
      created_by: gate.access.userId,
    })
    .select('id')
    .single()
  if (insertRes.error) return { ok: false, error: insertRes.error.message }
  const recordId = String(insertRes.data.id)

  const file = formData.get('attachment')
  if (file instanceof File && file.size > 0) {
    const up = await uploadHrAttachment(supabase, 'background-investigation', employeeId, recordId, file)
    if (!up.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employee_background_investigations').delete().eq('id', recordId)
      return up
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updRes = await (supabase as any)
      .from('employee_background_investigations').update({ attachment_url: up.path }).eq('id', recordId)
    if (updRes.error) return { ok: false, error: updRes.error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.background_investigation.create,
    resourceType: 'employee_background_investigations',
    resourceId: recordId,
    metadata: { employee_id: employeeId, overall_status: overallStatus },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id: recordId }
}

export async function deleteBackgroundInvestigation(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit background investigations')
  if (!gate.ok) return gate
  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('employee_background_investigations').delete().eq('id', id)
  if (error) return { ok: false, error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.background_investigation.delete,
    resourceType: 'employee_background_investigations',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true }
}
