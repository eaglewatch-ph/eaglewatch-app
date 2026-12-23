// lib/doc201/promise-actions.ts
'use server'

// Server actions of the hard-copy PROMISE half of the feature (plan rev 9: R6-1/R6-5, R7-2, R8-2, R8-8, R9-3, R9-4). The ledger writers
// are SECURITY DEFINER, service-role only (20261109150100 section 4/4b); this file owns who may call them:
//   * HR (document-edit gate: admin role AND an allowed section): record a promise for a guard (any promiser the RPC accepts), set /
//     replace / clear the promise on a pending Renewals row, Keep / Cancel a flagged promise, carry rejected / withdrawn paper to a
//     resubmission.
//   * A supervisor assigned to the guard's detachment OR covering it today (PHT): "Mark original collected".
//   * Undo of a promise or collected mark: HR, or the supervisor who recorded the collected mark.
// Every export authorizes (lint:authz), rate-limits, returns { ok, data } | { error }, audits every write, shows fixed retry text on a
// caught failure (h34), and revalidates ONCE at the end (h21).

import * as Sentry from '@sentry/nextjs'
import { revalidatePath } from 'next/cache'
import { DOC201_COPY_LIST_PAGES, revalidateDoc201CopyPages } from '@/lib/doc201/revalidate-pages'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { findEmployeeIdForUserOrThrow, getAuthUser } from '@/lib/auth'
import { logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { writeFailure } from '@/lib/supabase/action-failure'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isCoverageActiveOn } from '@/lib/notifications/coverage-window'
import { STALE_DOCUMENT_ERROR, UUID_RE } from '@/lib/doc201/copy-messages'
import { promiseDateMessage, promiseDateProblem } from '@/lib/doc201/promise-dates'
import { buildLaneOptions, type PromiseLaneOption, type PromiseLaneTarget } from '@/lib/doc201/promise-lanes'
import { loadCopyStatus } from '@/lib/doc201/copy-status'
import { maySuperviseOn, supervisorStanding } from '@/lib/doc201/supervisor-standing'

const DOC_KEY = /^[a-z0-9_]{1,60}$/
const PERMISSION = "You don't have permission to do that."
const RESOURCE = 'doc201_hard_copy_receipts'

export type PromiserChoice =
  | { role: 'guard' }
  | { role: 'supervisor'; userId: string }
  | { role: 'hr' }

export type PromiserOption = { role: 'guard' | 'supervisor'; userId: string | null; label: string }

export type PromiseWriteResult =
  | { ok: true; data: { ledgerId: number | null; promiseId: string | null; already?: true; cleared?: true } }
  | { error: string; stale?: true; uncertain?: true }

export type PromiseDialogData = {
  /** The server's PHT day: the date picker's default (+7) and bounds (today..+30) derive from it. */
  today: string
  guardName: string
  /** Selectable lanes, default first (R9-3). Empty = the guard has no document of that type and no pending renewal. */
  lanes: PromiseLaneOption[]
  /** HR only: who may be recorded as the promiser (the guard, or a supervisor assigned / covering today). */
  promisers: PromiserOption[]
}

const revalidateOnce = revalidateDoc201CopyPages

const isRedirect = (err: unknown) =>
  (err instanceof Error && err.message === 'NEXT_REDIRECT')
  || (typeof err === 'object' && err !== null && (err as { digest?: unknown }).digest?.toString().startsWith('NEXT_REDIRECT'))

function writerMessage(status: string | undefined, reason: unknown, verb: string): { error: string; stale?: true } {
  switch (status) {
    case 'stale': return { error: STALE_DOCUMENT_ERROR, stale: true }
    case 'not_pending': return { error: 'That renewal is no longer pending — refreshed', stale: true }
    case 'no_document': return { error: 'This guard has no current document of that type.' }
    case 'forbidden_promiser':
      if (reason === 'hr_only_type') return { error: 'This document is handled by HR only: a supervisor cannot be recorded for its original.' }
      return { error: reason === 'collected_needs_a_supervisor'
        ? "Only an assigned or covering supervisor of this guard's detachment can mark the original as collected."
        : 'That person cannot be recorded as setting the due date for this guard.' }
    case 'invalid':
      if (reason === 'promise_window') return { error: 'The hand-in date must be between today and 30 days from today.' }
      if (reason === 'promise_id_in_use') return { error: `Could not ${verb} — reload and try again.` }
      return { error: `Could not ${verb} — check the details and try again.` }
    default: return { error: `Could not ${verb} — try again.` }
  }
}

function laneArgs(lane: PromiseLaneTarget | undefined): { gen: string | null; sub: string | null } | null {
  if (!lane) return null
  if (lane.kind === 'current' && typeof lane.expectedGeneration === 'string' && UUID_RE.test(lane.expectedGeneration)) return { gen: lane.expectedGeneration, sub: null }
  if (lane.kind === 'pending' && typeof lane.submissionId === 'string' && UUID_RE.test(lane.submissionId)) return { gen: null, sub: lane.submissionId }
  return null
}

/** HR = admin role + an allowed edit section, WITHOUT throwing (requireDocumentEdit throws for non-admins). */
async function isDocumentEditor(): Promise<boolean> {
  const access = await getAdminAccess()
  return !!access?.isAdmin && (canEditSection(access, 'deployment') || canEditSection(access, 'human-resources'))
}

async function loadSupervisorOptions(admin: any, detachmentId: string, today: string): Promise<PromiserOption[]> {
  const [{ data: assigned, error: aErr }, { data: covs, error: cErr }] = await Promise.all([
    admin.from('detachment_supervisors').select('employees!employee_id(full_name, user_id, status)').eq('detachment_id', detachmentId),
    admin.from('dar_supervisor_coverage')
      .select('covering_from, covering_until, revoked_at, employees!covering_employee_id(full_name, user_id, status)').eq('detachment_id', detachmentId),
  ])
  if (aErr || cErr) throw new Error('supervisor options read failed')
  const out = new Map<string, PromiserOption>()
  const add = (e: any, suffix: string) => {
    if (!e?.user_id || isPermanentOutStatus(e.status) || out.has(e.user_id)) return
    out.set(e.user_id, { role: 'supervisor', userId: e.user_id, label: `${e.full_name ?? 'Supervisor'} (${suffix})` })
  }
  for (const r of assigned ?? []) add(r.employees, 'supervisor')
  for (const r of covs ?? []) if (isCoverageActiveOn(r, today)) add(r.employees, 'covering')
  return [...out.values()]
}

async function loadLanes(employeeId: string, docKey: string, today: string, admin: any): Promise<PromiseLaneOption[]> {
  const supabase = await createClient()
  const rows = (await loadCopyStatus(supabase, { today, employeeIds: [employeeId], wholeFile: true })).filter((r) => r.doc_key === docKey)
  const subIds = rows.map((r) => r.submission_id).filter((x): x is string => !!x)
  const submittedAt: Record<string, string | null> = {}
  if (subIds.length) {
    const { data, error } = await admin.from('doc201_renewal_submissions').select('id, submitted_at').in('id', subIds)
    if (error) throw new Error('submission read failed')
    for (const s of data ?? []) submittedAt[s.id] = s.submitted_at
  }
  return buildLaneOptions(rows, submittedAt)
}

/** HR: what the "Record promise" dialog needs (lanes with the pending one first, the promiser picker, the server's PHT day). */
export async function getPromiseDialogData(employeeId: string, docKey: string): Promise<{ ok: true; data: PromiseDialogData } | { error: string }> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  if (!UUID_RE.test(employeeId ?? '') || !DOC_KEY.test(docKey ?? '') || docKey === 'security_license') return { error: 'Pick a document.' }
  try {
    const admin = createAdminClient() as any
    const today = getRequestTodayPHT()
    const { data: emp, error } = await admin.from('employees').select('full_name, detachment_id').eq('id', employeeId).maybeSingle()
    if (error || !emp) return { error: 'Guard not found.' }
    const [lanes, sups] = await Promise.all([
      loadLanes(employeeId, docKey, today, admin),
      emp.detachment_id ? loadSupervisorOptions(admin, emp.detachment_id, today) : Promise.resolve([] as PromiserOption[]),
    ])
    return { ok: true, data: { today, guardName: emp.full_name ?? 'Guard', lanes, promisers: [{ role: 'guard', userId: null, label: `${emp.full_name ?? 'The guard'} (guard)` }, ...sups] } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:promise-dialog-data', level: 'error' })
    return { error: "Couldn't load the due date form — reload and try again." }
  }
}

export type RecordPromiseInput = {
  employeeId: string
  docKey: string
  /** YYYY-MM-DD in [today, today + 30] (PHT); re-validated here. */
  promisedBy: string
  promiser: PromiserChoice
  lane: PromiseLaneTarget
  /** Client-minted so a retry after a lost response is idempotent (the writer returns ok / already). */
  promiseId?: string
}

/** HR "Record promise" on someone's behalf: a ledger promise on the chosen lane (R6-5; the writer validates the promiser). */
export async function recordHardCopyPromise(input: RecordPromiseInput): Promise<PromiseWriteResult> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: RESOURCE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  if (!UUID_RE.test(input.employeeId ?? '')) return { error: 'Guard is required.' }
  if (typeof input.docKey !== 'string' || !DOC_KEY.test(input.docKey) || input.docKey === 'security_license') return { error: 'Pick a document.' }
  if (input.promiseId !== undefined && !UUID_RE.test(input.promiseId)) return { error: 'Could not set the due date — reload and try again.' }
  const lane = laneArgs(input.lane)
  if (!lane) return { error: 'Could not tell which document this is for — reload and try again.' }
  const today = getRequestTodayPHT()
  const problem = promiseDateProblem(input.promisedBy, today)
  if (problem) return { error: promiseDateMessage(problem) }
  const p = input.promiser
  let role: 'guard' | 'supervisor' | 'hr'
  let promiserEmployeeId: string | null = null
  let promiserUserId: string | null = null
  if (p?.role === 'guard') { role = 'guard'; promiserEmployeeId = input.employeeId }
  else if (p?.role === 'supervisor' && UUID_RE.test(p.userId ?? '')) { role = 'supervisor'; promiserUserId = p.userId }
  else if (p?.role === 'hr') { role = 'hr'; promiserUserId = userId }
  else return { error: 'Pick who set the due date.' }

  try {
    const admin = createAdminClient() as any
    const { data, error, status } = await admin.rpc('doc201_record_hard_copy_promise', {
      p_employee_id: input.employeeId, p_doc_key: input.docKey, p_kind: 'will_submit', p_promised_by: input.promisedBy,
      p_promiser_role: role, p_promiser_employee_id: promiserEmployeeId, p_promiser_user_id: promiserUserId,
      p_expected_generation: lane.gen, p_for_submission_id: lane.sub, p_actor: userId, p_today: today, p_promise_id: input.promiseId ?? null,
    })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Record', done: 'recorded', refused: 'Could not set the due date — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; reason?: unknown; promise_id?: string | null; ledger_id?: number | string | null; already?: boolean }
    if (res.status !== 'ok') return writerMessage(res.status, res.reason, 'set the due date')
    void logAuditEvent({
      action: 'doc201.hard_copy.promised', resourceType: RESOURCE, resourceId: res.ledger_id != null ? String(res.ledger_id) : undefined,
      metadata: { employee_id: input.employeeId, doc_key: input.docKey, lane: lane.sub ? 'pending' : 'current', promise_id: res.promise_id ?? null,
        promised_by: input.promisedBy, promiser_role: role },
    }).catch(() => {})
    revalidateOnce(input.employeeId)
    return { ok: true, data: { ledgerId: res.ledger_id != null ? Number(res.ledger_id) : null, promiseId: res.promise_id ?? null, ...(res.already ? { already: true as const } : {}) } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:record-promise', level: 'error' })
    return { error: 'Could not set the due date — try again. It may already be set.', uncertain: true }
  }
}

export type SetSubmissionPromiseInput = {
  submissionId: string
  /** null = clear the promise on this submission. */
  promisedBy: string | null
  /** Omitted = keep the promiser of the promise already on the row (a date-only change); a NEW promise must name one. */
  promiser?: PromiserChoice
  promiseId?: string
}

/**
 * HR on a pending Renewals row: set / replace / clear the promise that lives on the submission (a replacement mints a new promise id).
 * Accountable = promiser: a change that names no promiser keeps the existing promise's role and ids, READ HERE from the row (never taken from the
 * client), so a supervisor's or HR's promise stays theirs and its reminders keep routing to them. Only a NEW promise needs an explicit promiser.
 */
export async function setSubmissionPromise(input: SetSubmissionPromiseInput): Promise<PromiseWriteResult> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'doc201_renewal_submissions' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (!UUID_RE.test(input.submissionId ?? '')) return { error: 'Could not tell which renewal this is — reload and try again.' }
  if (input.promiseId !== undefined && !UUID_RE.test(input.promiseId)) return { error: 'Could not set the due date — reload and try again.' }

  const today = getRequestTodayPHT()
  const clearing = input.promisedBy === null
  if (!clearing) {
    const problem = promiseDateProblem(input.promisedBy, today)
    if (problem) return { error: promiseDateMessage(problem) }
  }
  try {
    const admin = createAdminClient() as any
    const { data: sub, error: subErr } = await admin.from('doc201_renewal_submissions')
      .select('employee_id, hard_copy_promise_kind, hard_copy_promiser_role, hard_copy_promiser_employee_id, hard_copy_promiser_user_id').eq('id', input.submissionId).maybeSingle()
    if (subErr) return { error: 'Could not set the due date — try again.' }
    if (!sub) return { error: 'That renewal is no longer pending — refreshed', stale: true }

    let role: string | null = null
    let promiserEmployeeId: string | null = null
    let promiserUserId: string | null = null
    let kind: 'will_submit' | 'collected' = 'will_submit'
    if (!clearing) {
      const p = input.promiser
      if (p === undefined && sub.hard_copy_promiser_role) {
        // Date-only change of an existing promise: the promiser (and their ids) stay exactly as stored. So does a supervisor's "original
        // collected" mark: sending 'will_submit' would turn it into an ordinary promise (custody flips back to the guard); the writer keeps
        // the stored collection day for the same promiser.
        if (sub.hard_copy_promise_kind === 'collected') kind = 'collected'
        role = sub.hard_copy_promiser_role
        if (role === 'guard') { promiserEmployeeId = sub.hard_copy_promiser_employee_id ?? sub.employee_id }
        else if (role === 'supervisor' || role === 'hr') {
          promiserUserId = sub.hard_copy_promiser_user_id ?? null
          if (!UUID_RE.test(promiserUserId ?? '')) return { error: 'Pick who set the due date.' }
        } else return { error: 'Pick who set the due date.' }
      }
      else if (p?.role === 'guard') { role = 'guard'; promiserEmployeeId = sub.employee_id }
      else if (p?.role === 'supervisor' && UUID_RE.test(p.userId ?? '')) { role = 'supervisor'; promiserUserId = p.userId }
      else if (p?.role === 'hr') { role = 'hr'; promiserUserId = userId }
      else return { error: 'Pick who set the due date.' }
    }
    const { data, error, status } = await admin.rpc('doc201_set_submission_promise', {
      p_submission_id: input.submissionId, p_kind: clearing ? null : kind, p_promised_by: clearing ? null : input.promisedBy,
      p_promiser_role: role, p_promiser_employee_id: promiserEmployeeId, p_promiser_user_id: promiserUserId,
      p_actor: userId, p_today: today, p_promise_id: input.promiseId ?? null,
    })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Save', done: 'saved', refused: 'Could not save the due date — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; reason?: unknown; promise_id?: string | null; already?: boolean; cleared?: boolean }
    if (res.status !== 'ok') return writerMessage(res.status, res.reason, 'save the due date')
    void logAuditEvent({
      action: clearing ? 'doc201.hard_copy.promise_cleared' : 'doc201.hard_copy.promise_set',
      resourceType: 'doc201_renewal_submissions', resourceId: input.submissionId,
      metadata: { employee_id: sub.employee_id, lane: 'pending', promise_id: res.promise_id ?? null, promised_by: input.promisedBy, promiser_role: role },
    }).catch(() => {})
    revalidateOnce(sub.employee_id)
    return { ok: true, data: { ledgerId: null, promiseId: res.promise_id ?? null, ...(res.already ? { already: true as const } : {}), ...(clearing ? { cleared: true as const } : {}) } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:set-submission-promise', level: 'error' })
    return { error: 'Could not save the due date — try again. It may already be saved.', uncertain: true }
  }
}

/** Resolve the caller as a supervisor of the guard's detachment TODAY (assigned, or covering today PHT). Throws on a failed read. */
async function supervisorGate(admin: any, userId: string, employeeId: string, today: string):
  Promise<{ ok: true; guardName: string } | { ok: false; error: string }> {
  const { data: guard, error } = await admin.from('employees').select('full_name, detachment_id').eq('id', employeeId).maybeSingle()
  if (error) throw new Error('guard read failed')
  if (!guard) return { ok: false, error: 'Guard not found.' }
  // Throws on a failed read (like the guard read above): the caller answers "try again", never the permanent PERMISSION refusal (#2096).
  const viewerEmployeeId = await findEmployeeIdForUserOrThrow(admin, userId)
  if (!viewerEmployeeId || !guard.detachment_id) return { ok: false, error: PERMISSION }
  const standing = await supervisorStanding(admin, viewerEmployeeId, guard.detachment_id)
  if (!maySuperviseOn(standing, today)) return { ok: false, error: PERMISSION }
  return { ok: true, guardName: guard.full_name ?? 'Guard' }
}

/**
 * What the "Mark original collected" dialog needs. Gate: a supervisor assigned to / covering the guard's detachment today, OR (with
 * `onBehalf`) HR under the document-edit gate, who records it on a supervisor's behalf (R7-2) and therefore also gets the supervisor picker.
 */
// authz-ok: delegates to supervisorGate in lib/doc201/promise-actions.ts (a supervisor assigned to / covering today the guard's detachment) or isDocumentEditor (admin role AND an allowed edit section) for HR
export async function getCollectDialogData(employeeId: string, docKey: string, onBehalf = false): Promise<{ ok: true; data: PromiseDialogData } | { error: string }> {
  const user = await getAuthUser()
  if (!user) return { error: 'Not signed in' }
  if (!UUID_RE.test(employeeId ?? '') || !DOC_KEY.test(docKey ?? '') || docKey === 'security_license') return { error: 'Pick a document.' }
  try {
    const admin = createAdminClient() as any
    const today = getRequestTodayPHT()
    if (onBehalf) {
      // HR opening the dialog on a supervisor's behalf (an admin who is ALSO a supervisor uses the plain supervisor path).
      if (!(await isDocumentEditor())) return { error: PERMISSION }
      const { data: emp, error } = await admin.from('employees').select('full_name, detachment_id').eq('id', employeeId).maybeSingle()
      if (error || !emp) return { error: 'Guard not found.' }
      const [lanes, sups] = await Promise.all([
        loadLanes(employeeId, docKey, today, admin),
        emp.detachment_id ? loadSupervisorOptions(admin, emp.detachment_id, today) : Promise.resolve([] as PromiserOption[]),
      ])
      return { ok: true, data: { today, guardName: emp.full_name ?? 'Guard', lanes, promisers: sups } }
    }
    const g = await supervisorGate(admin, user.id, employeeId, today)
    if (!g.ok) return { error: g.error }
    return { ok: true, data: { today, guardName: g.guardName, lanes: await loadLanes(employeeId, docKey, today, admin), promisers: [] } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:collect-dialog-data', level: 'error' })
    return { error: "Couldn't load the form — reload and try again." }
  }
}

export type MarkCollectedInput = {
  employeeId: string
  docKey: string
  /** The day the supervisor will hand the original to HR: [today, today + 30] (PHT). */
  handOverBy: string
  lane: PromiseLaneTarget
  promiseId?: string
  /**
   * HR only: the supervisor who holds the paper (profiles.id). The promiser becomes that supervisor and recorded_by stays HR. Present =
   * the HR path (document-edit gate required, denied otherwise); absent = the signed-in supervisor is the promiser.
   */
  onBehalfOfUserId?: string
}

/**
 * "Mark original collected" (R7-2): promiser = the signed-in supervisor, collected today; defaults to the pending lane. HR may record
 * it on a supervisor's behalf: the supervisor must be one the picker offers (assigned, or covering today), recorded_by stays HR.
 */
// authz-ok: delegates to supervisorGate in lib/doc201/promise-actions.ts (a supervisor assigned to / covering today the guard's detachment) or isDocumentEditor (admin role AND an allowed edit section) for HR
export async function markOriginalCollected(input: MarkCollectedInput): Promise<PromiseWriteResult> {
  const user = await getAuthUser()
  if (!user) return { error: 'Not signed in' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: RESOURCE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  if (!UUID_RE.test(input.employeeId ?? '')) return { error: 'Guard is required.' }
  if (typeof input.docKey !== 'string' || !DOC_KEY.test(input.docKey) || input.docKey === 'security_license') return { error: 'Pick a document.' }
  if (input.promiseId !== undefined && !UUID_RE.test(input.promiseId)) return { error: 'Could not record the mark — reload and try again.' }
  const lane = laneArgs(input.lane)
  if (!lane) return { error: 'Could not tell which document this is for — reload and try again.' }
  const today = getRequestTodayPHT()
  const problem = promiseDateProblem(input.handOverBy, today)
  if (problem) return { error: promiseDateMessage(problem) }

  try {
    const admin = createAdminClient() as any
    let promiserUserId = user.id
    let onBehalf = false
    if (input.onBehalfOfUserId !== undefined) {
      // HR on a supervisor's behalf: the promiser is the picked supervisor, who must be one the dialog could offer (the writer re-checks the same rule).
      if (!(await isDocumentEditor())) return { error: PERMISSION }
      if (typeof input.onBehalfOfUserId !== 'string' || !UUID_RE.test(input.onBehalfOfUserId)) return { error: 'Pick the supervisor who collected it.' }
      const { data: guard, error: gErr } = await admin.from('employees').select('detachment_id').eq('id', input.employeeId).maybeSingle()
      if (gErr) throw new Error('guard read failed')
      if (!guard) return { error: 'Guard not found.' }
      const options = guard.detachment_id ? await loadSupervisorOptions(admin, guard.detachment_id, today) : []
      if (!options.some((o) => o.userId === input.onBehalfOfUserId)) return { error: 'That person cannot be recorded as the supervisor for this guard.' }
      promiserUserId = input.onBehalfOfUserId
      onBehalf = input.onBehalfOfUserId !== user.id
    } else {
      const g = await supervisorGate(admin, user.id, input.employeeId, today)
      if (!g.ok) return { error: g.error }
    }
    const { data, error, status } = await admin.rpc('doc201_record_hard_copy_promise', {
      p_employee_id: input.employeeId, p_doc_key: input.docKey, p_kind: 'collected', p_promised_by: input.handOverBy,
      p_promiser_role: 'supervisor', p_promiser_employee_id: null, p_promiser_user_id: promiserUserId,
      p_expected_generation: lane.gen, p_for_submission_id: lane.sub, p_actor: user.id, p_today: today, p_promise_id: input.promiseId ?? null,
    })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Record', done: 'recorded', refused: 'Could not record the mark — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; reason?: unknown; promise_id?: string | null; ledger_id?: number | string | null; already?: boolean }
    if (res.status !== 'ok') return writerMessage(res.status, res.reason, 'record the mark')
    void logAuditEvent({
      action: 'doc201.hard_copy.collected', resourceType: RESOURCE, resourceId: res.ledger_id != null ? String(res.ledger_id) : undefined,
      metadata: { employee_id: input.employeeId, doc_key: input.docKey, lane: lane.sub ? 'pending' : 'current', promise_id: res.promise_id ?? null, hand_over_by: input.handOverBy, on_behalf: onBehalf },
    }).catch(() => {})
    revalidateOnce(input.employeeId)
    return { ok: true, data: { ledgerId: res.ledger_id != null ? Number(res.ledger_id) : null, promiseId: res.promise_id ?? null, ...(res.already ? { already: true as const } : {}) } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:mark-collected', level: 'error' })
    return { error: 'Could not record the mark — try again. It may already be recorded.', uncertain: true }
  }
}

/**
 * Undo a promise or a collected mark (clear row, history kept). HR (document-edit gate), or the supervisor who recorded the collected
 * mark. A receipt has its own undo (recordHardCopy 'cleared'); the writer refuses anything but a promised row.
 */
export async function undoPromiseRow(ledgerId: number): Promise<PromiseWriteResult> {
  const user = await getAuthUser()
  if (!user) return { error: 'Not signed in' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: RESOURCE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (!Number.isSafeInteger(ledgerId) || ledgerId <= 0) return { error: 'Pick a mark to undo.' }

  try {
    const admin = createAdminClient() as any
    const { data: row, error: rowErr } = await admin.from('doc201_hard_copy_receipts')
      .select('id, action, employee_id, doc_key, promise_kind, recorded_by, for_submission_id').eq('id', ledgerId).maybeSingle()
    if (rowErr) return { error: 'Could not undo — try again.' }
    if (!row || row.action !== 'promised') return { error: 'That mark no longer exists — refreshed', stale: true }

    const isHr = await isDocumentEditor()
    const ownCollectedMark = row.promise_kind === 'collected' && row.recorded_by === user.id
    if (!isHr && !ownCollectedMark) return { error: PERMISSION }

    const { data, error, status } = await admin.rpc('doc201_clear_hard_copy_row', { p_clears_id: ledgerId, p_actor: user.id })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Undo', done: 'undone', refused: 'Could not undo — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; reason?: unknown; ledger_id?: number | string | null; already?: boolean }
    if (res.status !== 'ok') return writerMessage(res.status, res.reason, 'undo')
    void logAuditEvent({
      action: row.promise_kind === 'collected' ? 'doc201.hard_copy.collected_undone' : 'doc201.hard_copy.promise_undone',
      resourceType: RESOURCE, resourceId: String(ledgerId),
      metadata: { employee_id: row.employee_id, doc_key: row.doc_key, lane: row.for_submission_id ? 'pending' : 'current', by: isHr ? 'hr' : 'supervisor' },
    }).catch(() => {})
    revalidateOnce(row.employee_id)
    return { ok: true, data: { ledgerId: res.ledger_id != null ? Number(res.ledger_id) : null, promiseId: null, ...(res.already ? { already: true as const } : {}) } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:undo-promise', level: 'error' })
    return { error: 'Could not undo — try again. It may already be undone.', uncertain: true }
  }
}

/** HR Keep / Cancel on a promise flagged version_check = mismatch (R8-2). One click, audited. */
export async function resolvePromiseMismatch(ledgerId: number, decision: 'keep' | 'cancel'): Promise<PromiseWriteResult | { error: string; alreadyResolved: 'keep' | 'cancel' }> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: RESOURCE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (!Number.isSafeInteger(ledgerId) || ledgerId <= 0) return { error: 'Pick a due date to resolve.' }
  if (decision !== 'keep' && decision !== 'cancel') return { error: 'Unknown decision.' }

  try {
    const admin = createAdminClient() as any
    const { data: row, error: rowErr } = await admin.from('doc201_hard_copy_receipts').select('employee_id').eq('id', ledgerId).maybeSingle()
    if (rowErr) return { error: 'Could not save the decision — try again.' }
    if (!row) return { error: 'This due date no longer needs a decision — refreshed', stale: true }
    const { data, error, status } = await admin.rpc('doc201_resolve_promise_mismatch', { p_row_id: ledgerId, p_decision: decision, p_actor: userId })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Save', done: 'saved', refused: 'Could not save the decision — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; reason?: unknown; resolution?: 'keep' | 'cancel'; ledger_id?: number | string | null; already?: boolean }
    if (res.status === 'already_resolved' && res.resolution) {
      return { error: res.resolution === 'keep' ? 'This due date was already kept — refreshed' : 'This due date was already cancelled — refreshed', alreadyResolved: res.resolution }
    }
    if (res.status === 'invalid' && res.reason === 'not_a_mismatch') return { error: 'This due date no longer needs a decision — refreshed', stale: true }
    if (res.status !== 'ok') return writerMessage(res.status, res.reason, 'save the decision')
    void logAuditEvent({
      action: decision === 'keep' ? 'doc201.hard_copy.mismatch_kept' : 'doc201.hard_copy.mismatch_cancelled',
      resourceType: RESOURCE, resourceId: String(ledgerId), metadata: { decision },
    }).catch(() => {})
    revalidateOnce(row.employee_id)
    return { ok: true, data: { ledgerId: res.ledger_id != null ? Number(res.ledger_id) : null, promiseId: null, ...(res.already ? { already: true as const } : {}) } }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:resolve-mismatch', level: 'error' })
    return { error: 'Could not save the decision — try again. It may already be saved.', uncertain: true }
  }
}

/** HR "Carry to the new submission" (R9-4): paper received for a rejected / withdrawn renewal moves onto the guard's resubmission. */
export async function carryToResubmission(oldSubmissionId: string, newSubmissionId: string):
  Promise<{ ok: true; data: { carried: number; materialised: number } } | { error: string; stale?: true; uncertain?: true }> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: RESOURCE })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (!UUID_RE.test(oldSubmissionId ?? '') || !UUID_RE.test(newSubmissionId ?? '') || oldSubmissionId === newSubmissionId) {
    return { error: 'Could not tell which renewals these are — reload and try again.' }
  }

  try {
    const admin = createAdminClient() as any
    const { data, error, status } = await admin.rpc('doc201_carry_to_resubmission', {
      p_old_submission_id: oldSubmissionId, p_new_submission_id: newSubmissionId, p_actor: userId,
    })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Carry', done: 'carried', refused: 'Could not carry the paper over — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; carried?: number | string; materialised?: number | string }
    switch (res.status) {
      case 'ok': {
        const carried = Number(res.carried ?? 0)
        const materialised = Number(res.materialised ?? 0)
        void logAuditEvent({
          action: 'doc201.hard_copy.carried', resourceType: 'doc201_renewal_submissions', resourceId: newSubmissionId,
          metadata: { from_submission_id: oldSubmissionId, carried, materialised },
        }).catch(() => {})
        // The carry RPC does not return the guard: read it off the new submission so the same page set as every other copy action is repainted
        // (a failed lookup still repaints the two lists, which read the projection whoever the guard is).
        const { data: sub } = await admin.from('doc201_renewal_submissions').select('employee_id').eq('id', newSubmissionId).maybeSingle()
        if (typeof sub?.employee_id === 'string') revalidateDoc201CopyPages(sub.employee_id)
        else for (const p of DOC201_COPY_LIST_PAGES) revalidatePath(p)
        return { ok: true, data: { carried, materialised } }
      }
      case 'not_pending': return { error: 'The new renewal is no longer pending — refreshed', stale: true }
      case 'old_not_cancelled': return { error: 'The earlier renewal is not rejected or withdrawn any more — refreshed', stale: true }
      case 'different_document': return { error: 'The two renewals are for different documents.' }
      case 'not_found': return { error: 'That renewal no longer exists — refreshed', stale: true }
      default: return { error: 'Could not carry the paper over — try again.' }
    }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:carry-resubmission', level: 'error' })
    return { error: 'Could not carry the paper over — try again. It may already be carried.', uncertain: true }
  }
}

/** HR: the supervisors a renewal-submit "original collected by <supervisor>" choice may name for this guard (assigned, or covering today). */
export async function getHardCopySupervisorOptions(employeeId: string): Promise<{ ok: true; data: PromiserOption[] } | { error: string }> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  if (!UUID_RE.test(employeeId ?? '')) return { error: 'Guard is required.' }
  try {
    const admin = createAdminClient() as any
    const { data: emp, error } = await admin.from('employees').select('detachment_id').eq('id', employeeId).maybeSingle()
    if (error || !emp) return { error: 'Guard not found.' }
    return { ok: true, data: emp.detachment_id ? await loadSupervisorOptions(admin, emp.detachment_id, getRequestTodayPHT()) : [] }
  } catch (err) {
    if (isRedirect(err)) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:supervisor-options', level: 'error' })
    return { error: "Couldn't load the supervisors — reload and try again." }
  }
}
