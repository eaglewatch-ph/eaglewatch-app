'use server'
//
// The writes of the 7th-day duty approval. Each one is a checked database function (seven_day_submit / _decide / _advance_submit /
// _advance_resubmit / _advance_decide): the authorization matrix, the self-decision rule, the version check and the locks are enforced THERE.
// These actions add the app-side layer:
//   - authorization (h13): the reports-sa section gate (view and edit axes) plus the role rule (admin tier or SA); a denial THROWS, it is never a result;
//   - input checks before the round trip: a text under 10 or over 1000 characters never reaches the database;
//   - the answer in fixed words (errors.ts), never database or exception text (h34); NEXT_REDIRECT is rethrown;
//   - one audit row per write with ids, counts and enums only: never a reason or a note;
//   - one batched revalidate at the end (both clients' tab and Non-Compliance page, the approvals list, and the guard's deviations page).
// The bulk approve and bulk return (approvers only) and the bulk filing are the same day writes, one call per case, on one loop (runCases).
import * as Sentry from '@sentry/nextjs'
import { revalidatePath } from 'next/cache'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { assertSectionView, requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent, resolveAuditContext } from '@/lib/audit-log'
import { getAuthUser } from '@/lib/auth'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isAdminRole } from '@/lib/roles'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { createClient } from '@/lib/supabase/server'
import { canOpenSevenDayApprovals } from './can-open-approvals'
import { sevenDayDb, type SevenDayDb } from './db'
import { isUuid } from '@/lib/uuid'
import {
  SEVEN_DAY_GENERIC_ERROR,
  SEVEN_DAY_NOTE_ERROR,
  SEVEN_DAY_NOTHING_APPROVED,
  SEVEN_DAY_NOTHING_RETURNED,
  SEVEN_DAY_NOTHING_SENT,
  SEVEN_DAY_REASON_ERROR,
  sevenDayApproveRefusal,
  sevenDayErrorText,
  sevenDayFileRefusal,
} from './errors'
import { loadSevenDayById } from './load'
import { asksForReliever, isReasonPreset, isValidReasonText, reasonTextToStore, type ReasonPreset } from './presets'
import {
  SEVEN_DAY_MAX_BULK_CASES,
  type SevenDayAdvanceOutcome,
  type SevenDayAdvanceSubmitRow,
  type SevenDayAdvanceWriteRow,
  type SevenDayApproveCase,
  type SevenDayApproveResult,
  type SevenDayCaseResult,
  type SevenDayDayWriteRow,
  type SevenDayFileCase,
  type SevenDayGroup,
  type SevenDayOutcome,
  type SevenDayReturnResult,
  type SevenDayWriteResult,
  type SevenDayWriteRow,
} from './types'

const MAX_DAYS = 100
const SECTION = 'reports-sa'
const BASE = '/dashboard/reports/securityassistant'

/**
 * Section gate (view + edit axes), then the role rule: only the admin tier and SAs can write here (the database matrix agrees: a supervisor
 * alone has no write right). Denials throw, as in the Non-Compliance actions. Returns the signed-in user.
 */
async function authorize(): Promise<{ id: string }> {
  await assertSectionView(SECTION)
  const edit = await requireSectionEdit(SECTION)
  if (!edit.ok) throw new Error(`Forbidden: ${edit.error}`)
  const user = await getAuthUser()
  if (!user) throw new Error('Forbidden: not signed in')
  const roles = (await getCurrentUserRoles()) as string[]
  if (!isAdminRole(roles) && !roles.includes('sa')) throw new Error('Forbidden: SA or admin role required')
  return { id: user.id }
}

/** A breadcrumb naming the action (a constant, never a caught value). */
function breadcrumb(action: string): void {
  try {
    Sentry.addBreadcrumb({ category: 'action.rejected', message: action, level: 'warning' })
  } catch {
    // Best effort: this runs on an error path.
  }
}

/** The fixed failure result, plus the breadcrumb. */
function failed(action: string, text: string = SEVEN_DAY_GENERIC_ERROR): { error: string } {
  breadcrumb(action)
  return { error: text }
}

/** One revalidate pass, after the write: both clients' tab and Non-Compliance page, the approvals list, plus the deviations page of each known guard. */
function revalidateSevenDay(...guardIds: (string | null)[]): void {
  for (const client of ['mcdonalds', 'planet-sports']) {
    revalidatePath(`${BASE}/${client}/seven-day-duty`)
    revalidatePath(`${BASE}/${client}/noncompliance`)
  }
  revalidatePath(`${BASE}/seven-day-approvals`)
  for (const guardId of new Set(guardIds)) {
    if (guardId) revalidatePath(`/dashboard/employees/${guardId}/deviations`)
  }
}

/** The guard of a day or request, read after the write only to know which deviations page to refresh. A failed read just skips that page. */
async function guardOf(db: SevenDayDb, table: 'seven_day_duties' | 'seven_day_advance_requests', id: string): Promise<string | null> {
  try {
    const { data, error } = await db.from(table).select('guard_id').eq('id', id).maybeSingle()
    if (error) return null
    const g = (data as { guard_id?: unknown } | null)?.guard_id
    return isUuid(g) ? g : null
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return null
  }
}

/**
 * After a day write: each returned row with the day as re-read (all ids share one guard and streak, the RPC enforces it), so the queue can paint the
 * new decision / justification whole. Best effort: a re-read that errors, finds nothing or sees another version never fails the write (`day: null`).
 */
async function withFreshDays(firstId: string, rows: SevenDayWriteRow[]): Promise<SevenDayDayWriteRow[]> {
  let fresh: SevenDayGroup | null = null
  try {
    const r = await loadSevenDayById(firstId)
    if ('ok' in r && r.ok) fresh = r.data
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
  }
  return rows.map((row) => {
    const day = fresh?.days.find((d) => d.id === row.id)
    return { ...row, day: day && day.version === row.version ? day : null }
  })
}

const isAskedValue = (v: unknown) => v === undefined || v === null || typeof v === 'boolean'
type AskedArg = { p_reliever_asked?: boolean }
/** The reliever answer as the database takes it: left out for another reason, and when there is none (a page opened before the question). */
const askedArg = (preset: ReasonPreset, asked: boolean | null | undefined): AskedArg =>
  asksForReliever(preset) && typeof asked === 'boolean' ? { p_reliever_asked: asked } : {}

type DayInput = { ids: string[]; versions: number[] } | null

/** 1..100 distinct uuids, one integer version each. */
function parseDays(dutyIds: unknown, versions: unknown): DayInput {
  if (!Array.isArray(dutyIds) || !Array.isArray(versions)) return null
  if (dutyIds.length < 1 || dutyIds.length > MAX_DAYS || dutyIds.length !== versions.length) return null
  if (!dutyIds.every(isUuid)) return null
  // Postgres answers in lowercase, and the answer is matched back to what was sent.
  const ids = (dutyIds as string[]).map((id) => id.toLowerCase())
  if (new Set(ids).size !== ids.length) return null
  if (!versions.every((v) => Number.isInteger(v) && v >= 0 && v <= 2_147_483_647)) return null
  return { ids, versions: versions as number[] }
}

const validVersion = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 2_147_483_647
const validDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

/** Rate limit, one consumption per write call (a 100-day selection is one call). */
async function limited(userId: string): Promise<{ error: string } | null> {
  const limit = await gate('default_server_action', `user:${userId}`, { userId })
  return limit.allowed ? null : { error: rateLimitError(limit, 'default_server_action').message }
}

type RpcOutcome = { rows: unknown[] } | { code: unknown }

async function callRpc(db: SevenDayDb, fn: string, args: Record<string, unknown>): Promise<RpcOutcome> {
  const { data, error } = await db.rpc(fn, args)
  if (error) return { code: error.code }
  return { rows: Array.isArray(data) ? data : data == null ? [] : [data] }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// days
// ---------------------------------------------------------------------------------------------------------------------------------

/** An approver approves / returns / rejects days that are for approval, or reopens approved / rejected ones (a note of 10..1000 characters is required for everything but approve). */
export async function decideSevenDay(
  dutyIds: string[],
  versions: number[],
  outcome: SevenDayOutcome,
  note: string | null,
): Promise<SevenDayWriteResult<SevenDayDayWriteRow[]>> {
  const user = await authorize()
  const days = parseDays(dutyIds, versions)
  if (!days || !['approved', 'returned', 'rejected', 'reopen'].includes(outcome)) return failed('seven-day:decide:input')
  const noteText = typeof note === 'string' ? note.trim() : ''
  if (outcome !== 'approved' && !isValidReasonText(noteText)) return failed('seven-day:decide:note', SEVEN_DAY_NOTE_ERROR)
  if (noteText.length > 1000) return failed('seven-day:decide:note', SEVEN_DAY_NOTE_ERROR)
  const blocked = await limited(user.id)
  if (blocked) return blocked
  try {
    const db = sevenDayDb(await createClient())
    const r = await callRpc(db, 'seven_day_decide', {
      p_duty_ids: days.ids,
      p_expected_versions: days.versions,
      p_outcome: outcome,
      p_note: noteText || null,
    })
    if ('code' in r) return failed('seven-day:decide', sevenDayErrorText(r.code))
    await logAuditEvent({
      action: AUDIT_ACTIONS.seven_day.decide,
      resourceType: 'seven_day_duty',
      resourceId: days.ids[0],
      metadata: { dutyIds: days.ids, count: days.ids.length, outcome },
    })
    revalidateSevenDay(await guardOf(db, 'seven_day_duties', days.ids[0]))
    return { ok: true, data: await withFreshDays(days.ids[0], r.rows as SevenDayWriteRow[]) }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return failed('seven-day:decide')
  }
}

/** The guards of the given days (at most one day per bulk case, so the list stays short). A failed read just skips their deviations pages. */
async function guardsOf(db: SevenDayDb, dutyIds: string[]): Promise<(string | null)[]> {
  try {
    const { data, error } = await db.from('seven_day_duties').select('guard_id').in('id', dutyIds)
    if (error || !Array.isArray(data)) return []
    return (data as { guard_id?: unknown }[]).map((r) => (isUuid(r.guard_id) ? r.guard_id : null))
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return []
  }
}

/** The answer's rows when it is exactly one row per sent day in the expected status, each one version on; else null. */
function answeredRows(rows: unknown[], sent: SevenDayApproveCase, status: SevenDayWriteRow['status']): SevenDayWriteRow[] | null {
  if (rows.length !== sent.ids.length) return null
  const expected = new Map(sent.ids.map((id, i) => [id, sent.versions[i] + 1]))
  for (const row of rows as (SevenDayWriteRow | null)[]) {
    const version = row ? expected.get(row.id) : undefined
    if (version === undefined || row?.status !== status || row.version !== version) return null
    expected.delete(row.id)
  }
  return rows as SevenDayWriteRow[]
}

/** 1..SEVEN_DAY_MAX_BULK_CASES cases, each valid on its own, no day in two of them. */
function parseCases(cases: unknown): SevenDayApproveCase[] | null {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > SEVEN_DAY_MAX_BULK_CASES) return null
  const parsed: SevenDayApproveCase[] = []
  for (const c of cases as ({ ids?: unknown; versions?: unknown } | null)[]) {
    const days = parseDays(c?.ids, c?.versions)
    if (!days) return null
    parsed.push(days)
  }
  const ids = parsed.flatMap((c) => c.ids)
  return new Set(ids).size === ids.length ? parsed : null
}

type CaseRun<S extends string> = {
  /** The action's name for the breadcrumb (a constant). */
  action: string
  rpc: string
  args: (c: SevenDayApproveCase, i: number) => Record<string, unknown>
  /** The status every answered row must have. */
  status: SevenDayWriteRow['status']
  outcome: S
  /** The words for a code the database raises on purpose; null = not one, the case may have been saved. */
  refusal: (code: unknown) => string | null
  audit: (c: SevenDayApproveCase, i: number) => Pick<Parameters<typeof logAuditEvent>[0], 'action' | 'metadata'>
  /** True when a 42501 is about the viewer, not the case, so the rest would be refused too. */
  forbiddenStops: boolean
}

/**
 * One database call per case (each takes one guard and streak). Each case is saved on its own, so the answer says what happened to each:
 * a refusal moves on to the next, while a lost or unexpected answer stops the run. One revalidate at the end, whatever happened.
 */
async function runCases<S extends string>(db: SevenDayDb, cases: readonly SevenDayApproveCase[], run: CaseRun<S>): Promise<SevenDayCaseResult<S>[]> {
  const results: SevenDayCaseResult<S>[] = cases.map(() => ({ outcome: 'not_tried' }))
  // One session read for the whole run, not one per audit row. An unresolved actor is not reused: each row then looks it up itself.
  const { actor } = await resolveAuditContext()
  for (const [i, c] of cases.entries()) {
    let r: RpcOutcome
    try {
      r = await callRpc(db, run.rpc, run.args(c, i))
    } catch (e) {
      if (isNextControlFlowError(e)) throw e
      results[i] = { outcome: 'unknown' }
      break
    }
    if ('code' in r) {
      const refusal = run.refusal(r.code)
      results[i] = refusal ? { outcome: 'refused', error: refusal } : { outcome: 'unknown' }
      if (!refusal || (run.forbiddenStops && r.code === '42501')) break
      continue
    }
    const rows = answeredRows(r.rows, c, run.status)
    if (!rows) {
      results[i] = { outcome: 'unknown' }
      break
    }
    results[i] = { outcome: run.outcome, rows }
    await logAuditEvent({
      actor: actor.id ? actor : undefined,
      resourceType: 'seven_day_duty',
      resourceId: c.ids[0],
      ...run.audit(c, i),
    })
  }

  if (results.some((r) => r.outcome !== run.outcome)) breadcrumb(run.action)
  // Also after a refusal or a lost answer: the page must show the days as they are now.
  const tried = cases.filter((_, i) => results[i].outcome !== 'not_tried')
  revalidateSevenDay(...(await guardsOf(db, tried.map((c) => c.ids[0]))))
  return results
}

const BULK_DECIDE = {
  approved: { action: 'seven-day:approve-cases', nothing: SEVEN_DAY_NOTHING_APPROVED },
  returned: { action: 'seven-day:return-cases', nothing: SEVEN_DAY_NOTHING_RETURNED },
} as const

/**
 * The two decisions an approver makes on several cases, one seven_day_decide call each; a 42501 stops the run. `note` is null for an approval; a
 * return's one note goes to every case and is checked before any database call. It never goes in an audit row or a breadcrumb.
 */
async function decideCases<S extends keyof typeof BULK_DECIDE>(
  outcome: S,
  cases: unknown,
  note: string | null,
): Promise<SevenDayWriteResult<SevenDayCaseResult<S>[]>> {
  const user = await authorize()
  // authorize() admits SAs; deciding in bulk is for approvers only.
  const [roles, access] = await Promise.all([getCurrentUserRoles(), getAdminAccess()])
  if (!canOpenSevenDayApprovals(roles, access)) throw new Error('Forbidden: approver role required')
  const { action, nothing } = BULK_DECIDE[outcome]
  const parsed = parseCases(cases)
  if (!parsed) return failed(`${action}:input`, nothing)
  if (outcome === 'returned' && !isValidReasonText(note)) return failed(`${action}:note`, `${nothing} ${SEVEN_DAY_NOTE_ERROR}`)
  const blocked = await limited(user.id)
  if (blocked) return { error: `${nothing} ${blocked.error}` }

  let db: SevenDayDb
  try {
    db = sevenDayDb(await createClient())
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return failed(action, nothing)
  }

  const data = await runCases(db, parsed, {
    action,
    rpc: 'seven_day_decide',
    args: (c) => ({ p_duty_ids: c.ids, p_expected_versions: c.versions, p_outcome: outcome, p_note: note }),
    status: outcome,
    outcome,
    refusal: sevenDayApproveRefusal,
    audit: (c) => ({ action: AUDIT_ACTIONS.seven_day.decide, metadata: { dutyIds: c.ids, count: c.ids.length, outcome } }),
    forbiddenStops: true,
  })
  return { ok: true, data }
}

/** An approver approves several cases. */
export async function approveSevenDayCases(cases: SevenDayApproveCase[]): Promise<SevenDayApproveResult> {
  return decideCases('approved', cases, null)
}

/** An approver returns several cases to the SA with one shared note (10..1000 characters). */
export async function returnSevenDayCases(cases: SevenDayApproveCase[], note: string): Promise<SevenDayReturnResult> {
  return decideCases('returned', cases, typeof note === 'string' ? note.trim() : '')
}

/**
 * An SA (or an admin on behalf) files the reasons of several cases, one seven_day_submit call each, with the days, versions and reason the
 * person saw. A 42501 does not stop the run: one site that moved must not block the rest.
 */
export async function submitSevenDayCases(cases: SevenDayFileCase[]): Promise<SevenDayWriteResult<SevenDayCaseResult<'filed'>[]>> {
  const user = await authorize()
  const parsed = parseCases(cases)
  if (!parsed) return failed('seven-day:submit-cases:input', SEVEN_DAY_NOTHING_SENT)
  const reasons: { preset: string; text: string; asked: AskedArg }[] = []
  for (const c of cases) {
    if (!isAskedValue(c.asked)) return failed('seven-day:submit-cases:input', SEVEN_DAY_NOTHING_SENT)
    const text = isReasonPreset(c.preset) ? reasonTextToStore(c.preset, c.text) : null
    if (text === null) return failed('seven-day:submit-cases:text', `${SEVEN_DAY_NOTHING_SENT} ${SEVEN_DAY_REASON_ERROR}`)
    reasons.push({ preset: c.preset, text, asked: askedArg(c.preset as ReasonPreset, c.asked) })
  }
  const blocked = await limited(user.id)
  if (blocked) return { error: `${SEVEN_DAY_NOTHING_SENT} ${blocked.error}` }

  let db: SevenDayDb
  try {
    db = sevenDayDb(await createClient())
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return failed('seven-day:submit-cases', SEVEN_DAY_NOTHING_SENT)
  }

  const data = await runCases(db, parsed, {
    action: 'seven-day:submit-cases',
    rpc: 'seven_day_submit',
    args: (c, i) => ({ p_duty_ids: c.ids, p_expected_versions: c.versions, p_reason_preset: reasons[i].preset, p_reason_text: reasons[i].text, ...reasons[i].asked }),
    status: 'for_approval',
    outcome: 'filed',
    refusal: sevenDayFileRefusal,
    audit: (c, i) => ({ action: AUDIT_ACTIONS.seven_day.submit, metadata: { dutyIds: c.ids, count: c.ids.length, preset: reasons[i].preset } }),
    forbiddenStops: false,
  })
  return { ok: true, data }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// advance requests (the guard's expected day 7, filed on day 5 or 6)
// ---------------------------------------------------------------------------------------------------------------------------------

/** Files an advance request for the guard's expected day 7. `latestWorkDate` is the guard's latest duty date as the SA saw it (a stale date answers P0409). */
export async function submitAdvance(
  guardId: string,
  latestWorkDate: string,
  preset: string,
  text: string,
  asked?: boolean | null,
): Promise<SevenDayWriteResult<SevenDayAdvanceSubmitRow>> {
  const user = await authorize()
  if (!isUuid(guardId) || !validDate(latestWorkDate) || !isReasonPreset(preset) || !isAskedValue(asked)) return failed('seven-day:advance-submit:input')
  const reason = reasonTextToStore(preset, text)
  if (reason === null) return failed('seven-day:advance-submit:text', SEVEN_DAY_REASON_ERROR)
  const blocked = await limited(user.id)
  if (blocked) return blocked
  try {
    const db = sevenDayDb(await createClient())
    const r = await callRpc(db, 'seven_day_advance_submit', {
      p_guard_id: guardId,
      p_latest_work_date: latestWorkDate,
      p_reason_preset: preset,
      p_reason_text: reason,
      ...askedArg(preset, asked),
    })
    if ('code' in r) return failed('seven-day:advance-submit', sevenDayErrorText(r.code))
    const row = r.rows[0] as SevenDayAdvanceSubmitRow | undefined
    if (!row) return failed('seven-day:advance-submit')
    await logAuditEvent({
      action: AUDIT_ACTIONS.seven_day.advance_submit,
      resourceType: 'seven_day_advance_request',
      resourceId: row.id,
      metadata: { guardId, preset },
    })
    revalidateSevenDay(guardId)
    return { ok: true, data: row }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return failed('seven-day:advance-submit')
  }
}

/** A returned advance request goes back for approval with a new preset + reason. */
export async function resubmitAdvance(
  requestId: string,
  version: number,
  preset: string,
  text: string,
  asked?: boolean | null,
): Promise<SevenDayWriteResult<SevenDayAdvanceWriteRow>> {
  const user = await authorize()
  if (!isUuid(requestId) || !validVersion(version) || !isReasonPreset(preset) || !isAskedValue(asked)) return failed('seven-day:advance-resubmit:input')
  const reason = reasonTextToStore(preset, text)
  if (reason === null) return failed('seven-day:advance-resubmit:text', SEVEN_DAY_REASON_ERROR)
  const blocked = await limited(user.id)
  if (blocked) return blocked
  try {
    const db = sevenDayDb(await createClient())
    const r = await callRpc(db, 'seven_day_advance_resubmit', {
      p_request_id: requestId,
      p_expected_version: version,
      p_reason_preset: preset,
      p_reason_text: reason,
      ...askedArg(preset, asked),
    })
    if ('code' in r) return failed('seven-day:advance-resubmit', sevenDayErrorText(r.code))
    const row = r.rows[0] as SevenDayAdvanceWriteRow | undefined
    if (!row) return failed('seven-day:advance-resubmit')
    await logAuditEvent({
      action: AUDIT_ACTIONS.seven_day.advance_resubmit,
      resourceType: 'seven_day_advance_request',
      resourceId: requestId,
      metadata: { preset },
    })
    revalidateSevenDay(await guardOf(db, 'seven_day_advance_requests', requestId))
    return { ok: true, data: row }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return failed('seven-day:advance-resubmit')
  }
}

/** An approver approves / returns / rejects an advance request that is for approval (a note of 10..1000 characters is required for return and reject). */
export async function decideAdvance(
  requestId: string,
  version: number,
  outcome: SevenDayAdvanceOutcome,
  note: string | null,
): Promise<SevenDayWriteResult<SevenDayAdvanceWriteRow>> {
  const user = await authorize()
  if (!isUuid(requestId) || !validVersion(version) || !['approved', 'returned', 'rejected'].includes(outcome)) {
    return failed('seven-day:advance-decide:input')
  }
  const noteText = typeof note === 'string' ? note.trim() : ''
  if (outcome !== 'approved' && !isValidReasonText(noteText)) return failed('seven-day:advance-decide:note', SEVEN_DAY_NOTE_ERROR)
  if (noteText.length > 1000) return failed('seven-day:advance-decide:note', SEVEN_DAY_NOTE_ERROR)
  const blocked = await limited(user.id)
  if (blocked) return blocked
  try {
    const db = sevenDayDb(await createClient())
    const r = await callRpc(db, 'seven_day_advance_decide', {
      p_request_id: requestId,
      p_expected_version: version,
      p_outcome: outcome,
      p_note: noteText || null,
    })
    if ('code' in r) return failed('seven-day:advance-decide', sevenDayErrorText(r.code))
    const row = r.rows[0] as SevenDayAdvanceWriteRow | undefined
    if (!row) return failed('seven-day:advance-decide')
    await logAuditEvent({
      action: AUDIT_ACTIONS.seven_day.advance_decide,
      resourceType: 'seven_day_advance_request',
      resourceId: requestId,
      metadata: { outcome },
    })
    revalidateSevenDay(await guardOf(db, 'seven_day_advance_requests', requestId))
    return { ok: true, data: row }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return failed('seven-day:advance-decide')
  }
}
