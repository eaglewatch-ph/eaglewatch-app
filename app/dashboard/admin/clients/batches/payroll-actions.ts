'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { parseBatchGraceInput } from '@/lib/payroll/period-auto-close'

const PATH = '/dashboard/admin/clients/batches'

// The raw database text is for the server log, not the user. The one failure worth telling them about is a
// duplicate batch number (batch_number is UNIQUE) — everything else gets neutral copy.
function saveFailure(action: string, error: { message: string; code?: string }): Error {
  console.error('[payroll-batches] write failed', { action, code: error.code, error })
  if (error.code === '23505') return new Error('A payroll batch with that number already exists')
  return new Error('Could not save this payroll batch. Reload and try again.')
}

function parseBatch(formData: FormData) {
  const batch_number = parseInt(formData.get('batch_number') as string, 10)
  const start_day = parseInt(formData.get('start_day') as string, 10)
  const end_day = parseInt(formData.get('end_day') as string, 10)
  const receive_hours_day = parseInt(formData.get('receive_hours_day') as string, 10)
  const release_pay_day = parseInt(formData.get('release_pay_day') as string, 10)
  const active = formData.get('active') === 'on'
  // Blank = null = use the Settings default; the DB CHECK (0-60) is the backstop for this whole-day rule.
  const grace = parseBatchGraceInput(formData.get('period_close_grace_days'))
  if (!grace.ok) throw new Error('Close grace days must be a whole number between 0 and 60, or blank')
  const period_close_grace_days = grace.value

  for (const [label, v] of [
    ['Batch number', batch_number],
    ['Start day', start_day],
    ['End day', end_day],
    ['Receive Hours day', receive_hours_day],
    ['Release Pay day', release_pay_day],
  ] as const) {
    if (!v || isNaN(v)) throw new Error(`${label} is required`)
  }
  for (const [label, v] of [
    ['Start day', start_day],
    ['End day', end_day],
    ['Receive Hours day', receive_hours_day],
    ['Release Pay day', release_pay_day],
  ] as const) {
    if (v < 1 || v > 31) throw new Error(`${label} must be between 1 and 31`)
  }

  return { batch_number, start_day, end_day, receive_hours_day, release_pay_day, active, period_close_grace_days }
}

export async function addPayrollBatch(formData: FormData): Promise<void> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const fields = parseBatch(formData)
  const supabase = await createClient()
  const { error } = await supabase.from('payroll_batches').insert(fields as never)
  if (error) throw saveFailure('addPayrollBatch', error)
  if (fields.period_close_grace_days !== null) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.payroll.batch.grace_days_change,
      resourceType: 'payroll_batch',
      metadata: { batch_number: fields.batch_number, old: null, new: fields.period_close_grace_days },
    }).catch(() => {})
  }
  revalidatePath(PATH)
}

export async function updatePayrollBatch(id: string, formData: FormData): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const fields = parseBatch(formData)
  const supabase = await createClient()
  // The old value, for the audit entry below (old -> new). A failed look is NOT "no override": the entry is then written
  // with old recorded as unknown (null + old_unknown), never skipped, because the change may still move every close date.
  const { data: before, error: beforeError } = await supabase
    .from('payroll_batches').select('period_close_grace_days').eq('id', id).maybeSingle()
  if (beforeError) console.error('[updatePayrollBatch] previous grace days read failed', { error: beforeError })
  const oldUnknown = Boolean(beforeError)
  const oldGrace = (before as { period_close_grace_days: number | null } | null)?.period_close_grace_days ?? null
  const { data: updated, error } = await supabase.from('payroll_batches').update(fields as never).eq('id', id).select('id')
  if (error) throw saveFailure('updatePayrollBatch', error)
  // RLS filters a denied (or already-deleted) row to 0 rows with NO error: never audit a change that did not happen.
  if (Array.isArray(updated) && updated.length > 0 && (oldUnknown || oldGrace !== fields.period_close_grace_days)) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.payroll.batch.grace_days_change,
      resourceType: 'payroll_batch',
      resourceId: id,
      metadata: {
        batch_number: fields.batch_number, old: oldUnknown ? null : oldGrace, new: fields.period_close_grace_days,
        ...(oldUnknown ? { old_unknown: true } : {}),
      },
    }).catch(() => {})
  }
  revalidatePath(PATH)
}

export async function deletePayrollBatch(id: string): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const { error } = await supabase.from('payroll_batches').delete().eq('id', id)
  if (error) {
    console.error('[deletePayrollBatch] delete failed', { error })
    throw new Error('Could not delete this payroll batch. Reload and try again.')
  }
  revalidatePath(PATH)
}
