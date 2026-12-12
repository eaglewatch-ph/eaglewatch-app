'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'

const PATH = '/dashboard/admin/clients/batches'

// The raw database text is for the server log, not the user. The one failure worth telling them about is a
// duplicate batch number (batch_number is UNIQUE) — everything else gets neutral copy.
function saveFailure(action: string, error: { message: string; code?: string }): Error {
  console.error('[billing-batches] write failed', { action, code: error.code, error })
  if (error.code === '23505') return new Error('A billing batch with that number already exists')
  return new Error('Could not save this billing batch. Reload and try again.')
}

function parseBatch(formData: FormData) {
  const batch_number = parseInt(formData.get('batch_number') as string, 10)
  const start_day = parseInt(formData.get('start_day') as string, 10)
  const end_day = parseInt(formData.get('end_day') as string, 10)
  const active = formData.get('active') === 'on'

  if (!batch_number || isNaN(batch_number)) throw new Error('Batch number is required')
  for (const [label, v] of [
    ['Start day', start_day],
    ['End day', end_day],
  ] as const) {
    if (!v || isNaN(v)) throw new Error(`${label} is required`)
    if (v < 1 || v > 31) throw new Error(`${label} must be between 1 and 31`)
  }

  return { batch_number, start_day, end_day, active }
}

export async function addBillingBatch(formData: FormData): Promise<void> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const fields = parseBatch(formData)
  const supabase = await createClient()
  const { error } = await supabase.from('billing_batches').insert(fields as never)
  if (error) throw saveFailure('addBillingBatch', error)
  revalidatePath(PATH)
}

export async function updateBillingBatch(id: string, formData: FormData): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const fields = parseBatch(formData)
  const supabase = await createClient()
  const { error } = await supabase.from('billing_batches').update(fields as never).eq('id', id)
  if (error) throw saveFailure('updateBillingBatch', error)
  revalidatePath(PATH)
}

export async function deleteBillingBatch(id: string): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const { error } = await supabase.from('billing_batches').delete().eq('id', id)
  if (error) {
    console.error('[deleteBillingBatch] delete failed', { error })
    throw new Error('Could not delete this billing batch. Reload and try again.')
  }
  revalidatePath(PATH)
}
