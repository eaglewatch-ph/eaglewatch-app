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
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

// Every number box of the store form with the name the form gives it: the three counts and the 14 schedule boxes.
const NUMBER_FIELDS: [field: string, label: string][] = [
  ['ds_count', 'Day shift guards'],
  ['ns_count', 'Night shift guards'],
  ['augment_count', 'Augmentation guards'],
  ...[['auth_ds', 'Auth DS'], ['auth_ns', 'Auth NS']].flatMap(([prefix, shift]) =>
    DAYS.map((day, i): [string, string] => [`${prefix}_${day}`, `${shift}, ${DAY_NAMES[i]}`])),
]

function parseFormData(fd: FormData): { error: string } | { values: Record<string, unknown> } {
  const text = (key: string) => String(fd.get(key) ?? '').trim()
  const name = text('name')
  if (!name) return { error: 'Enter the store name.' }
  const area = text('area')
  if (!area) return { error: 'Enter the area.' }
  const status = text('status') as StoreStatus
  if (status !== 'active' && status !== 'inactive') return { error: 'Status must be Active or Inactive.' }
  const numbers: Record<string, number> = {}
  for (const [field, label] of NUMBER_FIELDS) {
    const n = Number(fd.get(field) || 0) // blank = 0
    if (!Number.isInteger(n) || n < 0) return { error: `${label} must be a whole number, 0 or more.` }
    numbers[field] = n
  }
  return {
    values: {
      name,
      area,
      client_id: text('client_id') || null,
      store_type_id: text('store_type_id') || null,
      detachment_id: text('detachment_id') || null,
      batch_id: text('batch_id') || null,
      ...numbers,
      status,
      client_email_recipients: text('client_email_recipients').split(',').map((s) => s.trim()).filter(Boolean),
      remarks: text('remarks') || null,
    },
  }
}

export async function createStore(
  _prevState: { error?: string },
  formData: FormData
): Promise<{ error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: gate.error }
  const parsed = parseFormData(formData)
  if ('error' in parsed) return parsed
  const supabase = await createClient()
  const { error } = await supabase.from('stores').insert(parsed.values as never)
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
  const parsed = parseFormData(formData)
  if ('error' in parsed) return parsed
  const supabase = await createClient()
  // .select('id'): an update that matched no row (removed, or refused by RLS) returns no error and is not a save.
  const { data: updated, error } = await supabase
    .from('stores')
    .update(parsed.values as never)
    .eq('id', id)
    .select('id')
  if (error) {
    console.error('[stores] could not update the store', { storeId: logId(id), code: error.code })
    return { error: userFacingDbError(error, 'Could not save the store. Please try again.') }
  }
  if (!updated?.length) {
    console.error('[stores] the store update matched no row', { storeId: logId(id) })
    return { error: "This store was not found or you can't change it. Nothing was saved." }
  }
  redirect(LIST_PATH)
}
