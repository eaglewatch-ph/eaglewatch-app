// app/dashboard/admin/human-resources/employees/[id]/appraisals/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { uploadHrAttachment } from '@/lib/employee-profile/hr-attachments'
import { APPRAISAL_CRITERIA, validatePeriod } from '@/lib/employee-profile/appraisals'
import { todayPHT } from '@/lib/datetime/pht'

function str(fd: FormData, k: string): string | null {
  const v = fd.get(k)
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t === '' ? null : t
}

const VALID_RECOMMENDATION = new Set(['retain', 'promote', 'retrain', 'separate'])

export async function createAppraisal(
  formData: FormData,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit performance appraisals')
  if (!gate.ok) return gate

  const employeeId = str(formData, 'employee_id')
  const periodStart = str(formData, 'period_start')
  const periodEnd = str(formData, 'period_end')
  if (!employeeId) return { ok: false, error: 'Missing employee' }
  const periodCheck = validatePeriod(periodStart ?? '', periodEnd ?? '')
  if (!periodCheck.ok) return periodCheck

  const criteria: Record<string, number> = {}
  for (const key of APPRAISAL_CRITERIA) {
    const raw = str(formData, `crit_${key}`)
    if (raw != null) {
      const n = Number(raw)
      if (!Number.isNaN(n)) criteria[key] = n
    }
  }
  const overallRaw = str(formData, 'overall_rating')
  const overall = overallRaw != null && !Number.isNaN(Number(overallRaw)) ? Number(overallRaw) : null
  const recommendation = str(formData, 'recommendation')
  if (recommendation != null && !VALID_RECOMMENDATION.has(recommendation)) {
    return { ok: false, error: 'Invalid recommendation' }
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const insertRes = await (supabase as any)
    .from('employee_appraisals')
    .insert({
      employee_id: employeeId,
      period_start: periodStart,
      period_end: periodEnd,
      appraiser_name: str(formData, 'appraiser_name'),
      overall_rating: overall,
      criteria_scores: criteria,
      strengths: str(formData, 'strengths'),
      areas_for_improvement: str(formData, 'areas_for_improvement'),
      recommendation,
      created_by: gate.access.userId,
    })
    .select('id')
    .single()
  if (insertRes.error) return { ok: false, error: insertRes.error.message }
  const recordId = String(insertRes.data.id)

  const file = formData.get('attachment')
  if (file instanceof File && file.size > 0) {
    const up = await uploadHrAttachment(supabase, 'appraisals', employeeId, recordId, file)
    if (!up.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employee_appraisals').delete().eq('id', recordId)
      return up
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updRes = await (supabase as any)
      .from('employee_appraisals').update({ attachment_url: up.path }).eq('id', recordId)
    if (updRes.error) return { ok: false, error: updRes.error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.appraisal.create,
    resourceType: 'employee_appraisals',
    resourceId: recordId,
    metadata: { employee_id: employeeId, period_start: periodStart, period_end: periodEnd },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id: recordId }
}

export async function acknowledgeAppraisal(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit performance appraisals')
  if (!gate.ok) return gate
  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  const today = todayPHT()
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('employee_appraisals').update({ acknowledged_at: today }).eq('id', id)
  if (error) return { ok: false, error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.appraisal.acknowledge,
    resourceType: 'employee_appraisals',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true }
}

export async function deleteAppraisal(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'edit performance appraisals')
  if (!gate.ok) return gate
  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('employee_appraisals').delete().eq('id', id)
  if (error) return { ok: false, error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.appraisal.delete,
    resourceType: 'employee_appraisals',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true }
}
