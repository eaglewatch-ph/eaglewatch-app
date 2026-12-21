'use server'

// Server actions of the Beyond 12 / Unmanned Post supervisor report. Every write is a checked database function (beyond12_file /
// _update / _acknowledge / _reopen: coverage, stage rules, optimistic concurrency and the department-only acknowledgement are enforced
// THERE); these actions gate the caller, map the function's answer to plain words, notify, audit and redirect.
//
// Authorization: requireSupervisorOrAdmin + requireSectionEdit('reports-supervisor') (the h13 section gate) on file / update / reopen /
// search; acknowledge needs the admin tier and the database checks the department. Denials THROW; a section-gate refusal and every
// caught failure return fixed words (never database or exception text).

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { activeRoles, getMyProfileRead, requireSupervisorOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { PROFILE_READ_RETRY, requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { throwSignedOut, isSignedOutRejection } from '@/lib/auth/signed-out'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { isAdminRole } from '@/lib/roles'
import { isUuid } from '@/lib/uuid'
import type { Beyond12Dept } from '@/types/reports'
import { BEYOND_12_MESSAGES as WORDS, type Beyond12ActionState, type Beyond12GuardHit } from './action-types'
import { beyond12FieldLabel } from './labels'
import { toReportPayload } from './form-data'
import { notifyBeyond12 } from './notify'
import { BEYOND_12_LIST_PATH } from './paths'
import type { Beyond12ReportType, Beyond12Stage } from './types'

const SECTION = 'reports-supervisor'
const FORBIDDEN = 'Forbidden: supervisor or admin role required' // the message requireSupervisorOrAdmin throws

type RpcAnswer = {
  status?: string
  id?: string
  stage?: string
  duplicate_id?: string | null
  missing?: string[] | null
  finalized?: boolean
  acks_cleared?: boolean
  closed?: boolean
}
type Outcome = { redirectTo: string } | { state: Beyond12ActionState }

const asString = (v: FormDataEntryValue | null): string => (typeof v === 'string' ? v.trim() : '')
const reportTypeOf = (v: unknown): Beyond12ReportType | null => (v === 'beyond_12_hours' || v === 'unmanned_post' ? v : null)
const detailPath = (id: string) => `${BEYOND_12_LIST_PATH}/${id}`

function invalidState(missing: string[], wantsFinal: boolean): Beyond12ActionState {
  const labels = missing.map(beyond12FieldLabel).join(', ')
  return {
    error: wantsFinal
      ? `Some details needed for Final are missing: ${labels}.`
      : `Some details need fixing: ${labels}.`,
    code: 'invalid',
    missing,
  }
}

function guardMovedState(): Beyond12ActionState {
  return { error: WORDS.guardMoved, code: 'guard_moved', missing: ['guard_id'] }
}

function duplicateState(duplicateId: string | null | undefined): Beyond12ActionState {
  return { error: WORDS.duplicate, code: 'duplicate', ...(duplicateId ? { duplicateId } : {}) }
}

/** Words for a function error: 42501 = the caller's coverage / role changed since the page loaded. Everything else is the fixed retry text. */
function errorWords(code: string | undefined, denied: string): string {
  return code === '42501' ? denied : WORDS.retry
}

/** Seconds the offline replay waits before retrying a save that failed in transit (same pause as the rate-limit and access-check retries). */
const TRANSPORT_RETRY_AFTER = 30

/** The SQLSTATEs the beyond12 functions raise on purpose: 42501 coverage / role, 22023 bad input, P0002 not found. Only these are final. */
const FINAL_REFUSAL_CODES = new Set(['42501', '22023', 'P0002'])

/**
 * Words for a failed file / update call. A refusal the database itself made on purpose (42501 coverage / role, 22023 bad input, P0002
 * not found: raised by the beyond12 functions) is final. Anything else (no code: a network or gateway failure; a connection or busy
 * code; a read-only / resource / internal error such as 25006, 53100, XX000) may be a save that did not land, or whose answer was lost,
 * and carries retryAfter so the offline replay keeps the report queued rather than moving it to the failed list. Safe to retry: both
 * functions are idempotent on the client submission / op id.
 */
function saveFailureState(error: { code?: unknown }): Beyond12ActionState {
  const code = typeof error.code === 'string' ? error.code : undefined
  if (code === undefined || !FINAL_REFUSAL_CODES.has(code)) {
    return { error: WORDS.retry, retryAfter: TRANSPORT_RETRY_AFTER }
  }
  return { error: errorWords(code, WORDS.noCoverage) }
}

/**
 * The caller gate of file / update, decided from ONE profile read. A server action runs outside React's per-request cache(), so each
 * of getMyProfileRead / requireSupervisorOrAdmin / getAdminAccess would make its OWN profiles read; a failure of a later one must never
 * surface as a plain Forbidden (the offline replay fails that for good). So the role is decided here from the read this function holds:
 *   - the read failed         -> retryable answer (same shape the section gate gives)
 *   - no supervisor / admin   -> throws the same Forbidden requireSupervisorOrAdmin throws (activeRoles + isAdminRole, as lib/auth.ts)
 *   - role confirmed          -> requireSupervisorOrAdmin still runs (the gate of record); its own re-read can only deny when that
 *     read failed or the role was revoked in between, and a Forbidden after a confirmed role is answered retryable, so the next replay
 *     decides again from a fresh read.
 */
async function callerGate(): Promise<Beyond12ActionState | null> {
  const { profile, readFailed } = await getMyProfileRead()
  if (readFailed) return { ...PROFILE_READ_RETRY }
  const roles = activeRoles(profile)
  if (!isAdminRole(roles) && !roles.includes('supervisor')) throw new Error(FORBIDDEN)
  try {
    await requireSupervisorOrAdmin()
  } catch (error) {
    if (error instanceof Error && error.message === FORBIDDEN) return { ...PROFILE_READ_RETRY }
    throw error
  }
  return null
}

/**
 * The section gate (requireSectionEdit -> getAdminAccess, a third profiles read, plus the restrictions read for a classified admin).
 * A failed profile read comes back as retryAfter already; a thrown failure of the restrictions read ("Could not load...") is a failed
 * read too, so it is answered retryable instead of escaping as a permanent error. A signed-out rejection still propagates.
 */
async function sectionGate(): Promise<Beyond12ActionState | null> {
  try {
    const section = await requireSectionEdit(SECTION)
    return section.ok ? null : { error: section.error, retryAfter: section.retryAfter }
  } catch (error) {
    if (isSignedOutRejection(error)) throw error
    console.error('[beyond12] section gate read failed', { error })
    return { ...PROFILE_READ_RETRY }
  }
}

async function signedInUserId(): Promise<string> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throwSignedOut() // never redirect: the form stays mounted and a queued report is kept (#2034, #2053)
  return user.id
}

function audit(input: Parameters<typeof logAuditEvent>[0]): void {
  void logAuditEvent(input).catch(() => {})
}

// ---------------------------------------------------------------------------------------------------------------------------------
// file
// ---------------------------------------------------------------------------------------------------------------------------------

async function doFile(userId: string, fd: FormData): Promise<Outcome> {
  const detachmentId = asString(fd.get('detachment_id'))
  const stage = asString(fd.get('stage')) as Beyond12Stage
  const submissionId = asString(fd.get('client_submission_id'))
  if (!isUuid(detachmentId) || !isUuid(submissionId) || (stage !== 'initial' && stage !== 'final')) {
    return { state: { error: WORDS.retry } }
  }
  const allowDuplicate = asString(fd.get('allow_duplicate')) === '1'
  const report = toReportPayload(fd)
  const supabase = await createClient()

  // A retry of a filing that already landed is answered before the rate limit (a queued burst drains for free).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: earlier } = await (supabase as any)
    .from('beyond_12_hours').select('id, stage').eq('client_submission_id', submissionId).eq('submitted_by', userId).maybeSingle()
  if (!earlier) {
    const limit = await gate('field_report_submit', `user:${userId}`, { userId })
    if (!limit.allowed) {
      const limited = rateLimitError(limit, 'field_report_submit')
      return { state: { error: limited.message, code: limited.error, retryAfter: limited.retryAfter } } // code + retryAfter: the replay keeps a rate-limited report queued and holds the rest of its backlog
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('beyond12_file', {
    p_detachment_id: detachmentId,
    p_report: report,
    p_stage: stage,
    p_client_submission_id: submissionId,
    p_allow_duplicate: allowDuplicate,
  })
  if (error) {
    console.error('[beyond12] file failed', { detachmentId, code: error.code, error })
    return { state: saveFailureState(error) }
  }
  const res = (data ?? {}) as RpcAnswer
  const reportType = reportTypeOf(report.report_type)
  // After a save the page needs the new report in the list, and clears THIS detachment's draft (not another site's).
  const redirectTo = (id: string) =>
    `${detailPath(id)}?sent=1&flash=beyond12_sent&draft_scope=${encodeURIComponent(`det:${detachmentId}`)}`

  if (res.status === 'created' && res.id) {
    await notifyBeyond12({
      type: stage === 'final' ? 'beyond_12_finalized' : 'beyond_12_filed',
      reportId: res.id, detachmentId, reportType, stage, opId: submissionId,
    })
    audit({
      action: AUDIT_ACTIONS.beyond_12.filed,
      resourceType: 'beyond_12_hours',
      resourceId: res.id,
      metadata: { detachment_id: detachmentId, stage, report_type: reportType, allow_duplicate: allowDuplicate },
    })
    return { redirectTo: redirectTo(res.id) }
  }
  if (res.status === 'replayed' && res.id) {
    // The first call committed. Its notice may not have gone out (the response was lost mid-flight): send it only if none exists.
    const storedStage: Beyond12Stage = res.stage === 'final' ? 'final' : 'initial'
    await notifyBeyond12({
      type: storedStage === 'final' ? 'beyond_12_finalized' : 'beyond_12_filed',
      reportId: res.id, detachmentId, reportType, stage: storedStage, opId: submissionId, onlyIfNone: true,
    })
    return { redirectTo: redirectTo(res.id) }
  }
  if (res.status === 'duplicate') return { state: duplicateState(res.duplicate_id) }
  if (res.status === 'guard_moved') return { state: guardMovedState() }
  if (res.status === 'invalid') return { state: invalidState(res.missing ?? [], stage === 'final') }
  console.error('[beyond12] file answered unexpectedly', { detachmentId, status: res.status })
  return { state: { error: WORDS.retry } }
}

export async function fileBeyond12(_prev: Beyond12ActionState, fd: FormData): Promise<Beyond12ActionState> {
  // The throwing signed-in check comes FIRST: requireSupervisorOrAdmin redirects to /login with no user, and the offline replay counts a
  // NEXT_REDIRECT as success, which would silently drop the queued report.
  const userId = await signedInUserId()
  const caller = await callerGate()
  if (caller) return caller
  const section = await sectionGate()
  if (section) return section

  let outcome: Outcome
  try {
    outcome = await doFile(userId, fd)
  } catch (error) {
    if (isSignedOutRejection(error)) throw error
    console.error('[beyond12] file crashed', { error })
    return { error: WORDS.retry }
  }
  if ('state' in outcome) return outcome.state
  revalidatePath(BEYOND_12_LIST_PATH)
  redirect(outcome.redirectTo)
}

// ---------------------------------------------------------------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------------------------------------------------------------

async function doUpdate(userId: string, fd: FormData): Promise<Outcome> {
  const id = asString(fd.get('id'))
  // The version travels as the raw database string and is never parsed (a Date would cut the microseconds and make every save stale).
  const expectedUpdatedAt = asString(fd.get('expected_updated_at'))
  const opId = asString(fd.get('client_submission_id'))
  if (!isUuid(id) || !isUuid(opId) || !expectedUpdatedAt) return { state: { error: WORDS.retry } }
  const finalize = asString(fd.get('finalize')) === '1'
  const allowDuplicate = asString(fd.get('allow_duplicate')) === '1'
  const report = toReportPayload(fd)
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row } = await (supabase as any)
    .from('beyond_12_hours').select('id, detachment_id, report_type, stage, filed_via, applied_op_ids').eq('id', id).maybeSingle()
  const alreadyApplied = Array.isArray(row?.applied_op_ids) && row.applied_op_ids.includes(opId)
  if (!alreadyApplied) {
    const limit = await gate('field_report_submit', `user:${userId}`, { userId })
    if (!limit.allowed) {
      const limited = rateLimitError(limit, 'field_report_submit')
      return { state: { error: limited.message, code: limited.error, retryAfter: limited.retryAfter } } // code + retryAfter: the replay keeps a rate-limited report queued and holds the rest of its backlog
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('beyond12_update', {
    p_id: id,
    p_expected_updated_at: expectedUpdatedAt,
    p_op_id: opId,
    p_report: report,
    p_finalize: finalize,
    p_allow_duplicate: allowDuplicate,
  })
  if (error) {
    console.error('[beyond12] update failed', { reportId: id, code: error.code, error })
    return { state: saveFailureState(error) }
  }
  const res = (data ?? {}) as RpcAnswer
  const detachmentId: string | null = row?.detachment_id ?? null
  const reportType = reportTypeOf(report.report_type) ?? reportTypeOf(row?.report_type)
  const done = `${detailPath(id)}?sent=1`

  if (res.status === 'updated') {
    const stage: Beyond12Stage = res.stage === 'final' ? 'final' : 'initial'
    if (res.finalized) await notifyBeyond12({ type: 'beyond_12_finalized', reportId: id, detachmentId, reportType, stage, opId })
    if (res.acks_cleared) await notifyBeyond12({ type: 'beyond_12_updated', reportId: id, detachmentId, reportType, stage, opId })
    audit({
      action: AUDIT_ACTIONS.beyond_12.updated,
      resourceType: 'beyond_12_hours',
      resourceId: id,
      metadata: { detachment_id: detachmentId, stage, finalized: res.finalized === true, acks_cleared: res.acks_cleared === true },
    })
    return { redirectTo: done }
  }
  if (res.status === 'replayed') {
    // The edit already landed once. Only a lost "completed as Final" notice can be recovered (the rest of the first call's outcome is
    // not recorded): send it if no such notice exists for this report.
    if (finalize && res.stage === 'final') {
      await notifyBeyond12({ type: 'beyond_12_finalized', reportId: id, detachmentId, reportType, stage: 'final', opId, onlyIfNone: true })
    }
    return { redirectTo: done }
  }
  if (res.status === 'stale') return { state: { error: WORDS.stale } }
  if (res.status === 'locked') return { state: { error: row?.filed_via === 'guard' ? WORDS.legacy : WORDS.locked } }
  if (res.status === 'duplicate') return { state: duplicateState(res.duplicate_id) }
  if (res.status === 'guard_moved') return { state: guardMovedState() }
  if (res.status === 'invalid') return { state: invalidState(res.missing ?? [], finalize || row?.stage === 'final') }
  console.error('[beyond12] update answered unexpectedly', { reportId: id, status: res.status })
  return { state: { error: WORDS.retry } }
}

export async function updateBeyond12(_prev: Beyond12ActionState, fd: FormData): Promise<Beyond12ActionState> {
  const userId = await signedInUserId() // first, for the same reason as fileBeyond12
  const caller = await callerGate()
  if (caller) return caller
  const section = await sectionGate()
  if (section) return section

  let outcome: Outcome
  try {
    outcome = await doUpdate(userId, fd)
  } catch (error) {
    if (isSignedOutRejection(error)) throw error
    console.error('[beyond12] update crashed', { error })
    return { error: WORDS.retry }
  }
  if ('state' in outcome) return outcome.state
  const target = outcome.redirectTo
  revalidatePath(BEYOND_12_LIST_PATH)
  revalidatePath(target.split('?')[0])
  redirect(target)
}

// ---------------------------------------------------------------------------------------------------------------------------------
// acknowledge / reopen
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * One department acknowledges a Final report. `expectedUpdatedAt` is the version the person reviewed (raw string from the detail page):
 * if the report changed since, the answer is "review it again". The department itself is checked by the database.
 */
export async function acknowledgeBeyond12(
  id: string,
  dept: Beyond12Dept,
  expectedUpdatedAt: string,
): Promise<{ ok: true; closed: boolean } | { error: string }> {
  const access = await getAdminAccess()
  if (!access) throwSignedOut()
  if (!access.isAdmin) throw new Error('Forbidden: admin tier required')
  if (!isUuid(id) || (dept !== 'deployment' && dept !== 'manhour') || !expectedUpdatedAt) return { error: WORDS.retry }

  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('beyond12_acknowledge', {
      p_id: id, p_dept: dept, p_expected_updated_at: expectedUpdatedAt,
    })
    if (error) {
      console.error('[beyond12] acknowledge failed', { reportId: id, code: error.code, error })
      return { error: errorWords(error.code, WORDS.ackDenied) }
    }
    const res = (data ?? {}) as RpcAnswer
    if (res.status === 'acknowledged' || res.status === 'already') {
      const closed = res.closed === true
      if (res.status === 'acknowledged') {
        audit({
          action: AUDIT_ACTIONS.beyond_12.acknowledged,
          resourceType: 'beyond_12_hours',
          resourceId: id,
          metadata: { dept, closed },
        })
      }
      revalidatePath(detailPath(id))
      revalidatePath(BEYOND_12_LIST_PATH)
      return { ok: true, closed }
    }
    if (res.status === 'stale') return { error: WORDS.ackStale }
    if (res.status === 'not_final') return { error: WORDS.notFinal }
    if (res.status === 'locked') return { error: WORDS.legacy }
    return { error: WORDS.retry }
  } catch (error) {
    if (isSignedOutRejection(error)) throw error
    console.error('[beyond12] acknowledge crashed', { reportId: id, error })
    return { error: WORDS.retry }
  }
}

/** What the reopen notice needs about the report (the department's detachment filter). A failed read just sends it unfiltered. */
async function noticeContext(supabase: unknown, id: string): Promise<{ detachmentId: string | null; reportType: Beyond12ReportType | null }> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any).from('beyond_12_hours').select('detachment_id, report_type').eq('id', id).maybeSingle()
    return { detachmentId: data?.detachment_id ?? null, reportType: reportTypeOf(data?.report_type) }
  } catch {
    return { detachmentId: null, reportType: null }
  }
}

/** An admin reopens a report both departments acknowledged (clears both acknowledgements). The reason (5 to 500 characters) is STORED on the report
 *  by the database function and audited by LENGTH only; the notice to the departments never carries it. */
export async function reopenBeyond12(id: string, reason: string): Promise<{ ok: true } | { error: string }> {
  await requireSupervisorOrAdmin()
  const section = await requireSectionEdit(SECTION)
  if (!section.ok) return { error: section.error }
  if (!section.access.isAdmin) throw new Error('Forbidden: admin tier required')
  const trimmed = (reason ?? '').trim()
  if (trimmed.length < 5) return { error: WORDS.reopenReason }
  if (trimmed.length > 500) return { error: WORDS.reopenTooLong }
  if (!isUuid(id)) return { error: WORDS.retry }

  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('beyond12_reopen', { p_id: id, p_reason: trimmed })
    if (error) {
      console.error('[beyond12] reopen failed', { reportId: id, code: error.code, error })
      return { error: errorWords(error.code, WORDS.reopenDenied) }
    }
    const res = (data ?? {}) as RpcAnswer
    if (res.status === 'reopened') {
      const ctx = await noticeContext(supabase, id)
      await notifyBeyond12({ type: 'beyond_12_reopened', reportId: id, detachmentId: ctx.detachmentId, reportType: ctx.reportType, stage: 'final' })
      audit({
        action: AUDIT_ACTIONS.beyond_12.reopened,
        resourceType: 'beyond_12_hours',
        resourceId: id,
        metadata: { reason_length: trimmed.length },
      })
      revalidatePath(detailPath(id))
      revalidatePath(BEYOND_12_LIST_PATH)
      return { ok: true }
    }
    if (res.status === 'not_closed') return { error: 'This report is not closed, so there is nothing to reopen.' }
    if (res.status === 'locked') return { error: WORDS.legacy }
    return { error: WORDS.retry }
  } catch (error) {
    if (isSignedOutRejection(error)) throw error
    console.error('[beyond12] reopen crashed', { reportId: id, error })
    return { error: WORDS.retry }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// guard search (the recalled / covering guard may be on another detachment; the database returns six columns only)
// ---------------------------------------------------------------------------------------------------------------------------------

export async function searchBeyond12Guards(q: string, detachmentId: string): Promise<Beyond12GuardHit[]> {
  await requireSupervisorOrAdmin()
  const section = await requireSectionEdit(SECTION)
  if (!section.ok) return []
  const query = (q ?? '').trim()
  if (query.length < 2) return []

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('beyond12_search_guards', {
    p_q: query,
    p_detachment_id: isUuid(detachmentId) ? detachmentId : null,
    p_limit: 20,
  })
  if (error) {
    console.error('[beyond12] guard search failed', { code: error.code, error })
    throw new Error('Could not search guards.')
  }
  return ((data ?? []) as Beyond12GuardHit[]).map((h) => ({
    id: h.id,
    full_name: h.full_name,
    guard_code: h.guard_code ?? null,
    detachment_id: h.detachment_id ?? null,
    detachment_name: h.detachment_name ?? null,
    in_detachment: h.in_detachment === true,
  }))
}
