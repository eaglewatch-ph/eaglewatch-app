// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/actions.ts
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

export async function createUniformRelease(
  formData: FormData,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'record uniform releases')
  if (!gate.ok) return gate

  const employeeId = str(formData, 'employee_id')
  if (!employeeId) return { ok: false, error: 'Missing employee' }
  const itemName = str(formData, 'item_name')
  if (!itemName) return { ok: false, error: 'Item name is required' }
  const issuedAt = str(formData, 'issued_at')
  if (!issuedAt) return { ok: false, error: 'Issue date is required' }

  const qtyRaw = str(formData, 'quantity')
  const quantity = qtyRaw == null ? 1 : Number(qtyRaw)
  if (!Number.isInteger(quantity) || quantity < 1) {
    return { ok: false, error: 'Quantity must be a whole number ≥ 1' }
  }
  const unitRaw = str(formData, 'unit_value')
  const unitValue = unitRaw == null ? null : Number(unitRaw)
  if (unitValue != null && (!Number.isFinite(unitValue) || unitValue < 0)) {
    return { ok: false, error: 'Unit value must be a non-negative number' }
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const insertRes = await (supabase as any)
    .from('uniform_releases')
    .insert({
      employee_id: employeeId,
      item_name: itemName,
      item_category: str(formData, 'item_category'),
      size: str(formData, 'size'),
      quantity,
      unit_value: unitValue,
      issued_at: issuedAt,
      condition_on_issue: str(formData, 'condition_on_issue'),
      remarks: str(formData, 'remarks'),
      created_by: gate.access.userId,
    })
    .select('id')
    .single()
  if (insertRes.error) return { ok: false, error: insertRes.error.message }
  const recordId = String(insertRes.data.id)

  const file = formData.get('attachment')
  if (file instanceof File && file.size > 0) {
    const up = await uploadHrAttachment(supabase, 'uniform-releases', employeeId, recordId, file)
    if (!up.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('uniform_releases').delete().eq('id', recordId)
      return up
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updRes = await (supabase as any)
      .from('uniform_releases').update({ attachment_url: up.path }).eq('id', recordId)
    if (updRes.error) return { ok: false, error: updRes.error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.uniform_release.issue,
    resourceType: 'uniform_releases',
    resourceId: recordId,
    metadata: { employee_id: employeeId, item_name: itemName, quantity },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id: recordId }
}

export async function returnUniformRelease(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'record uniform releases')
  if (!gate.ok) return gate

  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  const returnedAt = str(formData, 'returned_at')
  if (!returnedAt) return { ok: false, error: 'Return date is required' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('uniform_releases')
    .update({ returned_at: returnedAt, return_condition: str(formData, 'return_condition') })
    .eq('id', id)
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.uniform_release.return,
    resourceType: 'uniform_releases',
    resourceId: id,
    metadata: { employee_id: employeeId, returned_at: returnedAt },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true }
}

export async function deleteUniformRelease(
  formData: FormData,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('human-resources', 'record uniform releases')
  if (!gate.ok) return gate
  const employeeId = str(formData, 'employee_id')
  const id = str(formData, 'id')
  if (!employeeId || !id) return { ok: false, error: 'Missing record' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('uniform_releases').delete().eq('id', id)
  if (error) return { ok: false, error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.uniform_release.delete,
    resourceType: 'uniform_releases',
    resourceId: id,
    metadata: { employee_id: employeeId },
  })
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true }
}
