// app/dashboard/admin/clients/detachments/[id]/supervisors-tab/mutations.ts
'use server'

// The writes of the Supervisors tab. Each checks the role and the Clients edit right, goes through one database function (the
// day-off: one column) and answers with a fixed text. A denial throws.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { SUPERVISOR_RETRY_TEXT, correctionOutcome, supervisorFailure, type CorrectionResult, type SupervisorFunction } from '@/lib/employees/supervisor-results'
import type { WriteFailure } from '@/lib/ui/use-record-write'
import { singleSidedCorrections, type PeriodEdit } from '@/lib/employees/supervisor-periods'
import { SUPERVISOR_DAY_OFF_VALUES, type SupervisorDayOff } from '@/types/master-lists'

/** `reread`: what is on screen may no longer be what is saved, so the screen refreshes once and keeps what was typed. */
export type MutationFailure = WriteFailure
export type MutationResult = { ok: true } | MutationFailure

const LIST_PATH = '/dashboard/admin/clients/detachments'
/** A new server render of the page is what makes the tab load again. */
const pagePath = (detachmentId: string) => `${LIST_PATH}/${detachmentId}`

async function gateEdit(): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
}

/** Never fails the call: the write it describes has committed. */
async function audit(detachmentId: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await logAuditEvent({ action: AUDIT_ACTIONS.detachment.update, resourceType: 'detachment', resourceId: detachmentId, metadata })
  } catch (error) {
    if ((error as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw error
    console.error('[supervisors-tab] audit entry not written', { detachmentId, error })
  }
}

/** Calls one of the functions. A database error is logged and answered with the general text; a refused right throws. */
async function callFunction(
  fn: SupervisorFunction,
  args: Record<string, unknown>,
  ids: { detachmentId: string; employeeId?: string },
): Promise<{ data: unknown } | MutationFailure> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await ((await createClient()) as any).rpc(fn, args)
  if (!error) return { data }
  console.error('[supervisors-tab] write failed', { detachmentId: ids.detachmentId, employeeId: ids.employeeId, error })
  if (error.code === '42501') throw new Error('You do not have the right to change this.')
  return { error: SUPERVISOR_RETRY_TEXT, reread: true }
}

// ─── One person ──────────────────────────────────────────────────────────────

/** The values of one assignment, by the database function's own key names. Only what is given is sent. */
export interface AssignmentValues {
  position?: string | null
  shift?: string | null
  promotion_order_label?: string | null
  /** YYYY-MM-DD */
  position_since?: string | null
  /** YYYY-MM-DD */
  supervisor_since?: string | null
  client_subsidized?: string | null
  agency_subsidized?: string | null
  count_override?: number | null
  standard_override?: string | null
}

export interface SaveAssignmentInput {
  detachmentId: string
  employeeId: string
  /** What the screen showed, for every key in `values` (reason apart). Adding someone: `{ assigned: false }`, plus
   *  `supervisor_since` when that is sent. */
  expected: AssignmentValues & { assigned?: boolean }
  values: AssignmentValues & { reason?: string | null }
  /** Other sites ticked for the same new position and date, with what the screen showed there. */
  alsoSites?: { detachment_id: string; position: string | null; position_since: string | null }[]
}

/** Add or edit one person on a detachment, with the dates and the allowance. */
export async function saveSupervisorAssignment(input: SaveAssignmentInput): Promise<MutationResult> {
  await gateEdit()
  const { detachmentId, employeeId } = input
  const also = input.alsoSites ?? []
  const res = await callFunction('save_supervisor_assignment',
    { p_detachment_id: detachmentId, p_employee_id: employeeId, p_expected: input.expected, p_new: input.values, p_also: also },
    { detachmentId, employeeId })
  if ('error' in res) return res
  const failure = supervisorFailure('save_supervisor_assignment', (res.data as { result?: unknown } | null)?.result)
  if (failure) return failure
  await audit(detachmentId, { fields: ['supervisors'], operation: 'save', employee_id: employeeId, also_detachment_ids: also.map((s) => s.detachment_id) })
  for (const id of [detachmentId, ...also.map((s) => s.detachment_id)]) revalidatePath(pagePath(id))
  return { ok: true }
}

export interface RemoveAssignmentInput {
  detachmentId: string
  employeeId: string
  /** What the screen showed. All four keys are needed, null included. */
  expected: AssignmentValues & {
    position: string | null
    shift: string | null
    promotion_order_label: string | null
    position_since: string | null
  }
  reason: string
}

export async function removeSupervisorAssignment(input: RemoveAssignmentInput): Promise<MutationResult> {
  await gateEdit()
  const { detachmentId, employeeId } = input
  const res = await callFunction('remove_supervisor_assignment',
    { p_detachment_id: detachmentId, p_employee_id: employeeId, p_expected: input.expected, p_reason: input.reason },
    { detachmentId, employeeId })
  if ('error' in res) return res
  const failure = supervisorFailure('remove_supervisor_assignment', (res.data as { result?: unknown } | null)?.result)
  if (failure) return failure
  await audit(detachmentId, { fields: ['supervisors'], operation: 'remove', employee_id: employeeId })
  revalidatePath(pagePath(detachmentId))
  return { ok: true }
}

// ─── Allowance amounts, many at once ─────────────────────────────────────────

export interface AmountRow {
  employee_id: string
  client_subsidized: string | null
  agency_subsidized: string | null
  /** The amounts the screen showed. */
  expected_client_subsidized: string | null
  expected_agency_subsidized: string | null
}

/** Paste many and Copy: every row is saved, or none. */
export async function saveSupervisorAmounts(
  detachmentId: string,
  rows: AmountRow[],
): Promise<{ ok: true; data: { changed: number } } | MutationFailure> {
  await gateEdit()
  if (rows.length === 0) return { ok: true, data: { changed: 0 } }
  const res = await callFunction('save_supervisor_amounts', { p_detachment_id: detachmentId, p_rows: rows }, { detachmentId })
  if ('error' in res) return res
  const answer = res.data as { result?: unknown; changed?: number } | null
  const failure = supervisorFailure('save_supervisor_amounts', answer?.result)
  if (failure) return failure
  await audit(detachmentId, { fields: ['supervisor_allowance'], operation: 'amounts', employee_ids: rows.map((r) => r.employee_id) })
  revalidatePath(pagePath(detachmentId))
  return { ok: true, data: { changed: answer?.changed ?? 0 } }
}

// ─── Supervisor since ────────────────────────────────────────────────────────

export interface SupervisorSinceInput {
  employeeId: string
  /** The date the screen showed. */
  expected: string | null
  /** null clears it. */
  date: string | null
}

export async function setSupervisorSince(detachmentId: string, input: SupervisorSinceInput): Promise<MutationResult> {
  await gateEdit()
  const { employeeId, expected, date } = input
  const res = await callFunction('set_supervisor_since', { p_rows: [{ employee_id: employeeId, expected, date }] }, { detachmentId, employeeId })
  if ('error' in res) return res
  const failure = supervisorFailure('set_supervisor_since', (res.data as { result?: unknown }[] | null)?.[0]?.result)
  if (failure) return failure
  await audit(detachmentId, { fields: ['supervisor_since'], employee_id: employeeId })
  revalidatePath(pagePath(detachmentId))
  return { ok: true }
}

// ─── Position history ────────────────────────────────────────────────────────

/** Correct the dates of periods. A boundary two periods share is sent once. */
export async function correctPositionPeriods(detachmentId: string, edits: PeriodEdit[]): Promise<CorrectionResult> {
  await gateEdit()
  if (edits.length === 0) return { ok: true, data: { failed: [], reread: false } }
  const { rows, coveredBy } = singleSidedCorrections(edits)
  const res = await callFunction('correct_position_periods', { p_rows: rows }, { detachmentId })
  if ('error' in res) return res
  const { failed, saved, reread } = correctionOutcome(edits, coveredBy, res.data)
  if (saved.length > 0) {
    await audit(detachmentId, { fields: ['supervisor_position_history'], operation: 'correct', period_ids: saved })
    revalidatePath(pagePath(detachmentId))
  }
  return { ok: true, data: { failed, reread } }
}

export interface AddPeriodInput {
  employeeId: string
  /** The site of the earlier position. */
  siteId: string
  position: string
  startedOn: string | null
  endedOn: string
  reason?: string | null
}

/** "Add an earlier position". `detachmentId` is the page it is added from. */
export async function addPositionPeriod(detachmentId: string, input: AddPeriodInput): Promise<MutationResult> {
  await gateEdit()
  const { employeeId, siteId } = input
  const res = await callFunction('add_position_period', {
    p_employee_id: employeeId, p_detachment_id: siteId, p_position: input.position, p_started_on: input.startedOn,
    p_ended_on: input.endedOn, p_reason: input.reason ?? null, p_source: 'manual', p_evidence_order_id: null,
  }, { detachmentId, employeeId })
  if ('error' in res) return res
  const failure = supervisorFailure('add_position_period', (res.data as { result?: unknown } | null)?.result)
  if (failure) return failure
  await audit(detachmentId, { fields: ['supervisor_position_history'], operation: 'add', employee_id: employeeId, site_id: siteId })
  revalidatePath(pagePath(detachmentId))
  return { ok: true }
}

// ─── Supervisor day-off ──────────────────────────────────────────────────────

/** `days` empty = not set. `seen` is what the card showed: nothing else is written over. */
export async function saveSupervisorDayOff(detachmentId: string, days: SupervisorDayOff[], seen: SupervisorDayOff[] | null): Promise<MutationResult> {
  await gateEdit()
  const listed = (list: unknown) => Array.isArray(list) && list.every((d) => SUPERVISOR_DAY_OFF_VALUES.includes(d))
  if (!listed(days) || (seen !== null && !listed(seen))) return { error: 'Choose the day-off from the list.' }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any
  const value = days.length > 0 ? days : null
  const update = supabase.from('detachments').update({ supervisor_day_off: value }).eq('id', detachmentId)
  // A write the database filtered out returns no row and no error.
  const guarded = seen === null ? update.is('supervisor_day_off', null) : update.eq('supervisor_day_off', `{${seen.join(',')}}`)
  const saved = await guarded.select('id').maybeSingle()
  if (saved.error) {
    console.error('[supervisors-tab] day-off not saved', { detachmentId, error: saved.error })
    return { error: SUPERVISOR_RETRY_TEXT, reread: true }
  }
  if (!saved.data) return supervisorFailure('save_supervisor_assignment', 'stale')!
  if (JSON.stringify(seen) !== JSON.stringify(value)) {
    await audit(detachmentId, { fields: ['supervisor_day_off'], changes: [{ field: 'supervisor_day_off', before: seen, after: value }] })
  }
  revalidatePath(pagePath(detachmentId))
  return { ok: true }
}
