'use server'

/* eslint-disable @typescript-eslint/no-explicit-any */
// HR > Supervisors writes. Each goes through its database function, which checks the caller again and compares what the
// screen showed with what is stored.

import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { SUPERVISOR_RETRY_TEXT, correctionOutcome, supervisorFailure, supervisorResultText, type CorrectionResult } from '@/lib/employees/supervisor-results'
import { singleSidedCorrections, type PeriodEdit } from '@/lib/employees/supervisor-periods'
import type { WriteFailure } from '@/lib/ui/use-record-write'

const PAGE = '/dashboard/admin/human-resources/supervisors'
/** The most rows one call of a batch function takes. */
const BATCH = 200
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** The role, the Human Resources edit right and the per-user rate limit of every write here. */
async function editGate(): Promise<{ error: string } | null> {
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, {
    userId: gate.access.userId,
    resourceType: 'supervisor_records',
  })
  return rl.allowed ? null : { error: rateLimitError(rl, 'default_server_action').message }
}

export async function addPromotionReason(classificationId: string, reason: string): Promise<{ ok: true } | { error: string }> {
  const denied = await editGate()
  if (denied) return denied
  const supabase = await createClient()
  // Offered only on a line without a reason, so that is what the database must still find.
  const { data, error } = await (supabase as any).rpc('add_classification_reason', { p_id: classificationId, p_expected: null, p_reason: reason })
  if (error) {
    console.error('[supervisors] could not add a reason', { error })
    return { error: SUPERVISOR_RETRY_TEXT }
  }
  const refused = supervisorResultText('add_classification_reason', data?.result)
  if (refused) return { error: refused }
  await logAuditEvent({ action: AUDIT_ACTIONS.employee.promotion_reason_add, resourceType: 'employee_classification_change', resourceId: classificationId, metadata: {} })
  revalidatePath(PAGE)
  return { ok: true }
}

export interface IncompleteDates {
  since: { employeeId: string; expected: string | null; date: string }[]
  positions: { periodId: number; date: string }[]
}

/** Saves every typed date. `results` has one entry per row, keyed `since:<employee>` / `position:<period>`: null = saved. */
export async function saveIncompleteDates(input: IncompleteDates): Promise<{ ok: true; results: Record<string, string | null> } | { error: string }> {
  const denied = await editGate()
  if (denied) return denied
  if ([...input.since, ...input.positions].some((r) => !ISO_DATE.test(r.date))) return { error: 'Enter each date as a valid date.' }
  const supabase = await createClient()
  const results: Record<string, string | null> = {}

  async function save<R>(
    fn: 'set_supervisor_since' | 'correct_position_periods', rows: R[], keyOf: (row: R) => string,
    argOf: (row: R) => unknown, idOf: (answer: any) => string,
  ) {
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH)
      const { data, error } = await (supabase as any).rpc(fn, { p_rows: batch.map(argOf) })
      if (error) console.error('[supervisors] could not save the dates', { error })
      const words = new Map(((error ? [] : data ?? []) as any[]).map((a) => [idOf(a), a.result]))
      for (const row of batch) results[keyOf(row)] = supervisorResultText(fn, words.get(keyOf(row)))
    }
  }

  await save('set_supervisor_since', input.since, (r) => `since:${r.employeeId}`,
    (r) => ({ employee_id: r.employeeId, expected: r.expected, date: r.date }), (a) => `since:${a.employee_id}`)
  // Only dates that were not known are offered here, on the period the person is in now.
  await save('correct_position_periods', input.positions, (r) => `position:${r.periodId}`,
    (r) => ({ id: r.periodId, expected: { started_on: null, ended_on: null }, started_on: r.date, ended_on: null }), (a) => `position:${a.id}`)

  const saved = Object.keys(results).filter((k) => results[k] === null)
  if (saved.length > 0) {
    for (const [i, rows] of chunkIds(saved, BATCH).entries()) {
      await logAuditEvent({ action: AUDIT_ACTIONS.employee.supervisor_dates_save, resourceType: 'supervisor_dates', metadata: { part: i, rows } })
    }
    revalidatePath(PAGE)
  }
  return { ok: true, results }
}

// ─── Position history, from the employee profile ─────────────────────────────

/** The profile and the Incomplete info list both show these dates. */
function revalidateHistory(employeeId: string) {
  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  revalidatePath(PAGE)
}

/** Correct the dates of one person's periods. A boundary two periods share is sent once. */
export async function correctSupervisorPeriods(employeeId: string, edits: PeriodEdit[]): Promise<CorrectionResult> {
  const denied = await editGate()
  if (denied) return denied
  if (edits.length === 0) return { ok: true, data: { failed: [], reread: false } }
  const { rows, coveredBy } = singleSidedCorrections(edits)
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('correct_position_periods', { p_rows: rows })
  if (error) {
    console.error('[supervisors] could not correct the position history', { employeeId, error })
    return { error: SUPERVISOR_RETRY_TEXT, reread: true }
  }
  const { failed, saved, reread } = correctionOutcome(edits, coveredBy, data)
  if (saved.length > 0) {
    await logAuditEvent({ action: AUDIT_ACTIONS.employee.supervisor_dates_save, resourceType: 'employee', resourceId: employeeId, metadata: { operation: 'correct', period_ids: saved } })
    revalidateHistory(employeeId)
  }
  return { ok: true, data: { failed, reread } }
}

/** "Add an earlier position" from the profile. */
export async function addSupervisorPeriod(
  employeeId: string,
  period: { siteId: string; position: string; startedOn: string | null; endedOn: string },
): Promise<{ ok: true } | WriteFailure> {
  const denied = await editGate()
  if (denied) return denied
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('add_position_period', {
    p_employee_id: employeeId, p_detachment_id: period.siteId, p_position: period.position, p_started_on: period.startedOn,
    p_ended_on: period.endedOn, p_reason: null, p_source: 'manual', p_evidence_order_id: null,
  })
  if (error) {
    console.error('[supervisors] could not add an earlier position', { employeeId, error })
    return { error: SUPERVISOR_RETRY_TEXT, reread: true }
  }
  const failure = supervisorFailure('add_position_period', data?.result)
  if (failure) return failure
  await logAuditEvent({ action: AUDIT_ACTIONS.employee.supervisor_dates_save, resourceType: 'employee', resourceId: employeeId, metadata: { operation: 'add', site_id: period.siteId } })
  revalidateHistory(employeeId)
  return { ok: true }
}
