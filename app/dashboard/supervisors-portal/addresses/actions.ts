'use server'

// The supervisor's address decisions (confirm, flag, withdraw a flag). The database decides who may act (preview, scope, eligibility, version, newest) inside
// ONE function per decision, with p_actor_user_id = the signed-in account; this file authenticates, checks the input shape, maps the answer to a plain
// sentence and repaints. The guard's notices are written by SQL in the decision transaction; telling HR is best effort after the commit.
// Every export here is a remotely callable action.
import { revalidatePath } from 'next/cache'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/uuid'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { notifyHrFlagOpened } from '@/lib/accessibility/address-check/notify'
import type { RestoreOutcome } from '@/lib/accessibility/address-check/types'
import { MISSING, NOT_ALLOWED, BUSY, SAVE_FAILED, isBusy, sentenceFor } from './messages'

const PAGE_PATH = '/dashboard/supervisors-portal/addresses'
const HOME_PATH = '/dashboard/supervisors-portal'

// 'hr' is HR's own value: a supervisor can only say they knew the area or interviewed the guard
type SupervisorHow = 'knows_area' | 'interviewed'
type FlagReasonCode = 'wrong_address' | 'looks_fake' | 'could_not_explain' | 'other'
const HOWS: readonly string[] = ['knows_area', 'interviewed']
const REASONS: readonly string[] = ['wrong_address', 'looks_fake', 'could_not_explain', 'other']
const NOTE_MAX = 500

type Result = { ok: true } | { error: string }
type RpcAnswer = { ok?: boolean; code?: string; case_id?: string; restore_outcome?: string }

async function requireSupervisor(): Promise<{ userId: string } | { error: string }> {
  let access: Awaited<ReturnType<typeof requireSupervisorOrAdmin>>
  try {
    access = await requireSupervisorOrAdmin()
  } catch {
    return { error: NOT_ALLOWED }
  }
  const limit = await gate('default_server_action', `user:${access.userId}`, { userId: access.userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  return { userId: access.userId }
}

async function callDecision(fn: string, args: Record<string, unknown>): Promise<{ answer: RpcAnswer } | { error: string }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc(fn, args)
  if (error) {
    console.error('[accessibility/address-check] supervisor decision failed', { fn, code: error.code })
    return { error: isBusy(error.code) ? BUSY : SAVE_FAILED }
  }
  const answer = (data ?? {}) as RpcAnswer
  return answer.ok === true ? { answer } : { error: sentenceFor(answer.code) }
}

function repaint() {
  revalidatePath(PAGE_PATH)
  revalidatePath(HOME_PATH)
}

/** The supervisor confirms the address the guard sent. `version` = the check's decision_version as loaded. */
export async function confirmAddress(input: { checkId: string; version: number; how: SupervisorHow }): Promise<Result> {
  const who = await requireSupervisor()
  if ('error' in who) return who
  if (!isUuid(input?.checkId) || !Number.isInteger(input?.version) || !HOWS.includes(input?.how)) return { error: MISSING }
  const res = await callDecision('accessibility_address_confirm', {
    p_check_id: input.checkId, p_expected_version: input.version, p_actor_user_id: who.userId, p_how: input.how,
  })
  if ('error' in res) return res
  repaint()
  return { ok: true }
}

/** The supervisor flags the address to HR: the chain's earlier address goes back when the database finds it still applies (restoreOutcome says what happened). A reason and how-checked are required; the note (HR only) is optional. */
export async function flagAddress(input: {
  checkId: string; version: number; reason: FlagReasonCode; how: SupervisorHow; note?: string
}): Promise<Result | { ok: true; restoreOutcome?: RestoreOutcome }> {
  const who = await requireSupervisor()
  if ('error' in who) return who
  if (!isUuid(input?.checkId) || !Number.isInteger(input?.version) || !HOWS.includes(input?.how) || !REASONS.includes(input?.reason)) return { error: MISSING }
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  if (note.length > NOTE_MAX) return { error: sentenceFor('bad_input') }
  const res = await callDecision('accessibility_address_flag', {
    p_check_id: input.checkId, p_expected_version: input.version, p_actor_user_id: who.userId,
    p_reason: input.reason, p_how: input.how, p_note: note === '' ? null : note,
  })
  if ('error' in res) return res
  // the flag and the guard's notices are committed; this send is best effort and never throws
  if (res.answer.case_id) {
    await notifyHrFlagOpened({ caseId: res.answer.case_id, checkId: input.checkId })
  }
  repaint()
  const outcome = res.answer.restore_outcome
  return { ok: true, restoreOutcome: outcome === 'restored' || outcome === 'changed_since' || outcome === 'disputed' ? outcome : undefined }
}

/** The deciding supervisor withdraws their flag. Bound to the case id and the check's version as loaded, so a stale withdraw cannot close a later case. */
export async function unflagAddress(input: { caseId: string; version: number; how: SupervisorHow }): Promise<Result> {
  const who = await requireSupervisor()
  if ('error' in who) return who
  if (!isUuid(input?.caseId) || !Number.isInteger(input?.version) || !HOWS.includes(input?.how)) return { error: MISSING }
  const res = await callDecision('accessibility_address_unflag', {
    p_case_id: input.caseId, p_expected_version: input.version, p_actor_user_id: who.userId, p_how: input.how,
  })
  if ('error' in res) return res
  repaint()
  return { ok: true }
}
