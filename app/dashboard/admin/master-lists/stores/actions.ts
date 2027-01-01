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
const SAVE_FAILED = 'Could not save the store. Please try again.'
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

// The form's fields as they are stored, read from the posted form or from a store row (the current one, or as opened).
function formValues(read: (field: string) => unknown) {
  const text = (field: string) => String(read(field) ?? '').trim()
  return {
    name: text('name'),
    area: text('area'),
    client_id: text('client_id') || null,
    store_type_id: text('store_type_id') || null,
    detachment_id: text('detachment_id') || null,
    batch_id: text('batch_id') || null,
    ...Object.fromEntries(NUMBER_FIELDS.map(([field]) => [field, Number(read(field) || 0)])), // blank = 0
    status: text('status') as StoreStatus,
    // A row's list turns into the same comma-separated text the box holds.
    client_email_recipients: text('client_email_recipients').split(',').map((s) => s.trim()).filter(Boolean),
    remarks: text('remarks') || null,
  }
}

type FormValues = ReturnType<typeof formValues> & Record<string, unknown>

function parseFormData(fd: FormData): { error: string } | { values: FormValues } {
  const values = formValues((field) => fd.get(field)) as FormValues
  if (!values.name) return { error: 'Enter the store name.' }
  if (!values.area) return { error: 'Enter the area.' }
  if (values.status !== 'active' && values.status !== 'inactive') return { error: 'Status must be Active or Inactive.' }
  for (const [field, label] of NUMBER_FIELDS) {
    const n = values[field] as number
    if (!Number.isInteger(n) || n < 0) return { error: `${label} must be a whole number, 0 or more.` }
  }
  return { values }
}

// Every field the form writes, under the form's own label, in the form's order.
const FIELD_LABELS: [field: string, label: string][] = [
  ['name', 'Name'], ['area', 'Area'], ['client_id', 'Client'], ['store_type_id', 'Store type'],
  ['detachment_id', 'Detachment'], ['batch_id', 'Batch'], ['status', 'Status'],
  ...NUMBER_FIELDS,
  ['client_email_recipients', 'Client email recipients'], ['remarks', 'Remarks'],
]

// Whether `value` is what the stores row holds in `field`: whole counts, a list of recipients, name, area and status as
// text, the rest text or null. A missing key never is.
function isRowValue(field: string, value: unknown): boolean {
  if (NUMBER_FIELDS.some(([f]) => f === field)) return Number.isInteger(value)
  if (field === 'client_email_recipients') return Array.isArray(value) && value.every((v) => typeof v === 'string')
  return typeof value === 'string' || (value === null && !['name', 'area', 'status'].includes(field))
}

// The values the edit form was opened with. Null (nothing to compare) when no `opened` field is posted: a page opened
// before the form sent it. 'unreadable' when the field is there but does not hold every form field of a row: a missing
// one would read as blank or 0 and hide another person's change, so that save cannot be checked.
function openedValues(fd: FormData): Record<string, unknown> | null | 'unreadable' {
  const posted = fd.get('opened')
  if (posted === null) return null
  try {
    const row = JSON.parse(String(posted)) as Record<string, unknown> | null
    const read = (field: string) => row?.[field]
    if (!FIELD_LABELS.every(([field]) => isRowValue(field, read(field)))) return 'unreadable'
    return formValues(read)
  } catch {
    return 'unreadable'
  }
}

// The labels of the fields someone else changed since the form was opened that this save would put back.
function conflictingFields(opened: Record<string, unknown>, row: Record<string, unknown>, submitted: FormValues): string[] {
  const current: Record<string, unknown> = formValues((field) => row[field])
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
  return FIELD_LABELS
    .filter(([field]) => differs(current[field], opened[field]) && differs(current[field], submitted[field]))
    .map(([, label]) => label)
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
): Promise<{ error?: string; conflict?: boolean }> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) return { error: gate.error }
  const parsed = parseFormData(formData)
  if ('error' in parsed) return parsed
  const opened = openedValues(formData)
  if (opened === 'unreadable') return { error: "This page could not check for other people's changes. Nothing was saved. Open the store again and retry." }
  const supabase = await createClient()

  const readRow = async () => {
    const { data, error } = await supabase.from('stores').select('*').eq('id', id).maybeSingle()
    if (error) console.error('[stores] could not read the store before saving it', { storeId: logId(id), code: error.code })
    return { row: data as Record<string, unknown> | null, error }
  }
  const notSaved = (error: { code?: string }) => ({ error: userFacingDbError(error, SAVE_FAILED) })
  const notFound = () => {
    console.error('[stores] the store update matched no row', { storeId: logId(id) })
    return { error: "This store was not found or you can't change it. Nothing was saved." }
  }

  let read = await readRow()
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (read.error) return notSaved(read.error)
    const { row } = read
    if (!row) return notFound()
    // No updated_at = its migration is not applied yet. A write with no row version could undo another save: refuse it.
    const seenAt = row.updated_at as string | undefined
    if (!seenAt) {
      console.error('[stores] the store has no updated_at to save against', { storeId: logId(id) })
      return { error: "Stores can't be edited for a few minutes while the app is being updated. Nothing was saved, and what you typed is still here. Please try again shortly." }
    }
    const changed = opened ? conflictingFields(opened, row, parsed.values) : []
    if (changed.length) {
      return {
        conflict: true,
        error: `Someone changed this store after you opened it: ${changed.join(', ')}. Nothing was saved, and what you typed is still here. Open the store in a new tab to see the new values.`,
      }
    }
    // Write only over the row just compared.
    // .select('id'): an update that matched no row (removed, or refused by RLS) returns no error and is not a save.
    const { data: updated, error } = await supabase.from('stores').update(parsed.values as never).eq('id', id).eq('updated_at', seenAt).select('id')
    if (error) {
      console.error('[stores] could not update the store', { storeId: logId(id), code: error.code })
      return notSaved(error)
    }
    if (updated?.length) {
      // Without this, the browser's Back shows the pre-save form and the next save posts old values.
      revalidatePath(`${LIST_PATH}/${id}`)
      redirect(LIST_PATH)
    }
    read = await readRow()
    // The same row as before: it was not another save that made the update miss.
    if (read.row && read.row.updated_at === seenAt) return notFound()
  }
  console.error('[stores] the store kept changing while it was being saved', { storeId: logId(id) })
  return { conflict: true, error: 'This store was changed by someone else while you were saving. Nothing was saved, and what you typed is still here. Please try again.' }
}
