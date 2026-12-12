'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { isValidPromotionOrderDate } from '@/lib/promotion-order/format-pure'

/**
 * Persist the default order date for a detachment's Promotion Order sheet
 * (`detachments.promotion_order_date`). Passing `null` clears it (the sheet
 * then falls back to today). Auto-saved when the admin picks a date in the
 * detachment-scoped Promotion Order toolbar.
 */
export async function setDetachmentPromotionOrderDate(
  detachmentId: string,
  date: string | null,
): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  const clean = (date ?? '').trim()
  const value = clean === '' ? null : clean
  // A real calendar date in 2000–2100: a date input mid-typing emits years like 0002 / 0020, which must never be stored.
  if (value !== null && !isValidPromotionOrderDate(value)) {
    return { error: 'Enter a valid order date (year 2000–2100).' }
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('detachments')
    .update({ promotion_order_date: value })
    .eq('id', detachmentId)

  if (error) return { error: 'Could not save the order date.' }

  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}/promotion-order`)
  return { ok: true }
}
