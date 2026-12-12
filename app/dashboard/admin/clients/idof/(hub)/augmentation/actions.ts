'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'

export async function reviewReport(formData: FormData) {
  // Same gate as every write in the sibling augmentation-actions.ts, which acts
  // on the SAME augmentation_reports rows. This one had only "is signed in", so
  // any authenticated account could acknowledge or flag a report by id.
  const gate = await requireAdminSectionEdit('reports-admin', 'review daily reports')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  const user = { id: gate.access.userId }

  const id = String(formData.get('id') ?? '')
  const status = String(formData.get('status') ?? '')
  const notes = String(formData.get('notes') ?? '')
  if (!id || !['acknowledged', 'flagged', 'pending'].includes(status)) {
    return { ok: false, error: 'Bad input' }
  }

  const { error } = await (supabase as any)
    .from('augmentation_reports')
    .update({
      review_status: status,
      reviewer_id: user.id,
      reviewed_at: new Date().toISOString(),
      reviewer_notes: notes || null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)

  if (error) return { ok: false, error: error.message }
  revalidatePath(`/dashboard/admin/clients/idof/augmentation`)
  revalidatePath(`/dashboard/admin/clients/idof/augmentation/${id}`)
  return { ok: true }
}
