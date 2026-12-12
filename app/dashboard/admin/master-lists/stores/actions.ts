'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import type { StoreStatus } from '@/types/master-lists'
import { logId } from '@/lib/uuid'

// Caller-supplied ids reach failure logs only when they are real uuids; anything else could be a pasted email or note.

const LIST_PATH = '/dashboard/admin/master-lists/stores'
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

function parseSchedule(fd: FormData, prefix: string): Record<string, number> {
  return Object.fromEntries(
    DAYS.map((day) => [`${prefix}_${day}`, Number(fd.get(`${prefix}_${day}`) || 0)])
  )
}

function parseFormData(fd: FormData) {
  return {
    name: (fd.get('name') as string).trim(),
    area: (fd.get('area') as string).trim(),
    client_id: (fd.get('client_id') as string) || null,
    store_type_id: (fd.get('store_type_id') as string) || null,
    detachment_id: (fd.get('detachment_id') as string) || null,
    batch_id: (fd.get('batch_id') as string) || null,
    ds_count: Number(fd.get('ds_count') || 0),
    ns_count: Number(fd.get('ns_count') || 0),
    augment_count: Number(fd.get('augment_count') || 0),
    ...parseSchedule(fd, 'auth_ds'),
    ...parseSchedule(fd, 'auth_ns'),
    status: fd.get('status') as StoreStatus,
    client_email_recipients: (fd.get('client_email_recipients') as string || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
    remarks: (fd.get('remarks') as string).trim() || null,
  }
}

export async function createStore(
  _prevState: { error?: string },
  formData: FormData
): Promise<{ error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const { error } = await supabase.from('stores').insert(parseFormData(formData) as never)
  if (error) {
    // Not the whole error: its `details` carries the failing row (contact emails, remarks).
    console.error('[stores] could not create the store', { code: error.code })
    return { error: userFacingDbError(error, 'Could not create the store. Please try again.') }
  }
  redirect(LIST_PATH)
}

export async function updateStore(
  id: string,
  _prevState: { error?: string },
  formData: FormData
): Promise<{ error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const { error } = await supabase
    .from('stores')
    .update(parseFormData(formData) as never)
    .eq('id', id)
  if (error) {
    console.error('[stores] could not update the store', { storeId: logId(id), code: error.code })
    return { error: userFacingDbError(error, 'Could not save the store. Please try again.') }
  }
  redirect(LIST_PATH)
}
