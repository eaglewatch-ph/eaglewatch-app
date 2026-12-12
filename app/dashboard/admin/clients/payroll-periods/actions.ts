'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { PERIOD_CODE_RE } from '@/lib/dmc/href'

const LIST_PATH = '/dashboard/admin/clients/payroll-periods'

// The code reaches DMC URLs and the client's signing email, whose send refuses any other shape (#3183): refuse it where the code is created.
const PERIOD_CODE_MSG = 'Period code may only use letters, digits, - and _ (max 40).'

function parse(fd: FormData) {
  return {
    period_code: ((fd.get('period_code') as string) || '').trim(),
    start_date: (fd.get('start_date') as string)?.trim(),
    end_date: (fd.get('end_date') as string)?.trim(),
    batch_id: (fd.get('batch_id') as string) || '',
    dmc_submission_date: (fd.get('dmc_submission_date') as string)?.trim() || null,
    payroll_release_date: (fd.get('payroll_release_date') as string)?.trim() || null,
    status: ((fd.get('status') as string) || 'open') as 'open' | 'closed',
  }
}

export async function addPayrollPeriod(formData: FormData): Promise<void> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const payload = parse(formData)
  if (!payload.period_code || !payload.start_date || !payload.end_date || !payload.batch_id) {
    throw new Error('Batch, period code, start date, and end date are required')
  }
  if (!PERIOD_CODE_RE.test(payload.period_code)) throw new Error(PERIOD_CODE_MSG)
  const { error } = await supabase.from('payroll_periods').insert(payload as never)
  // The client toasts "added" when this resolves, and raw DB text (constraint names) is not for users.
  if (error) {
    console.error('[addPayrollPeriod] insert failed', { error })
    throw new Error('Could not save this payroll period. Reload and try again.')
  }
  revalidatePath(LIST_PATH)
}

export async function updatePayrollPeriod(id: string, formData: FormData): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const payload = parse(formData)
  // The form sends the code it was opened with. Only a NEW code is held to the shape: a period saved before the rule (2026.09B) must still take an
  // edit of its dates, and renaming it just to do so would orphan the DMCs that store the code as text (PR #3294 R3-B5).
  // Compared and guarded as stored, untrimmed: a padded stored code (' SEP_A ') must match its own row (PR #3294 R6-B3).
  const original = (formData.get('original_period_code') as string) || ''
  if (!original) throw new Error('Could not save this payroll period. Reload and try again.')
  // A rename only when BOTH the raw and the trimmed submitted code differ from the stored one: a padded stored code left alone is not a rename (PR #3294
  // R7-B1), nor is a legacy code resubmitted with stray padding (R8-B1), while trimming a padded stored code on purpose still is.
  const renamed = ((formData.get('period_code') as string) || '') !== original && payload.period_code !== original
  if (renamed && !PERIOD_CODE_RE.test(payload.period_code)) {
    throw new Error(PERIOD_CODE_MSG)
  }
  // An untouched code is never written back: a stale form resubmitting the code it was opened with would undo a rename saved by someone else since,
  // orphaning the DMCs already stored under the new one (PR #3294 R4-B4, R5-B3). A real rename only applies while the code is still the one the form
  // was opened with.
  const { period_code: _untouched, ...withoutCode } = payload
  let query = supabase.from('payroll_periods').update((renamed ? payload : withoutCode) as never).eq('id', id)
  if (renamed) query = query.eq('period_code', original)
  const { data: updated, error } = await query.select('id')
  // The client toasts "saved" when this resolves, and raw DB text (constraint names) is not for users.
  if (error) {
    console.error('[updatePayrollPeriod] update failed', { error })
    throw new Error('Could not save this payroll period. Reload and try again.')
  }
  // RLS filters a denied (or already-deleted) row to 0 rows with NO error — the client would toast "saved".
  if (!updated || updated.length === 0) {
    throw new Error(
      renamed
        ? 'This payroll period was changed by someone else, or you do not have access to save it. Reload and try again.'
        : 'This payroll period was not found, or you do not have access to save it. Reload and try again.',
    )
  }
  revalidatePath(LIST_PATH)
}

export async function deletePayrollPeriod(id: string): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const { data: deleted, error } = await supabase.from('payroll_periods').delete().eq('id', id).select('id')
  // The client toasts "deleted" when this resolves, so a failed delete must reject rather than pass silently.
  // (sa_payroll_dmcs.payroll_period_id is ON DELETE CASCADE, so this is never an FK violation.)
  if (error) {
    console.error('[deletePayrollPeriod] delete failed', { error })
    throw new Error('Could not delete this payroll period. Reload and try again.')
  }
  // RLS filters a denied (or already-deleted) row to 0 rows with NO error — the client would toast "deleted".
  if (!deleted || deleted.length === 0) {
    throw new Error('This payroll period was not found, or you do not have access to delete it. Reload and try again.')
  }
  revalidatePath(LIST_PATH)
}

export async function closePayrollPeriod(id: string): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const { data: updated, error } = await supabase
    .from('payroll_periods')
    .update({ status: 'closed' } as never)
    .eq('id', id)
    .select('id')
  // The client toasts "closed" when this resolves, so a failed update must reject rather than pass silently.
  if (error) {
    console.error('[closePayrollPeriod] update failed', { error })
    throw new Error('Could not close this payroll period. Reload and try again.')
  }
  // RLS filters a denied (or already-deleted) row to 0 rows with NO error — reject, and never audit a change that did not happen.
  if (!updated || updated.length === 0) {
    throw new Error('This payroll period was not found, or you do not have access to close it. Reload and try again.')
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.payroll.period.close,
    resourceType: 'payroll_period',
    resourceId: id,
  }).catch(() => {})
  revalidatePath(LIST_PATH)
}

export async function reopenPayrollPeriod(id: string): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const { data: updated, error } = await supabase
    .from('payroll_periods')
    .update({ status: 'open' } as never)
    .eq('id', id)
    .select('id')
  // The client toasts "reopened" when this resolves, so a failed update must reject rather than pass silently.
  if (error) {
    console.error('[reopenPayrollPeriod] update failed', { error })
    throw new Error('Could not reopen this payroll period. Reload and try again.')
  }
  // RLS filters a denied (or already-deleted) row to 0 rows with NO error — reject, and never audit a change that did not happen.
  if (!updated || updated.length === 0) {
    throw new Error('This payroll period was not found, or you do not have access to reopen it. Reload and try again.')
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.payroll.period.open,
    resourceType: 'payroll_period',
    resourceId: id,
  }).catch(() => {})
  revalidatePath(LIST_PATH)
}
