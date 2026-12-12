// lib/guard-requests/status-transitions.ts
//
// Single funnel for every guard_requests.status change. Owns three things:
//
//   1. The transition rule table (pure, sync, exported for unit tests).
//   2. The write: ONE call to guard_request_transition (SQL, SECURITY INVOKER) that locks the request row, checks the expected status
//      (and, for an approve / a revise, the dates + reason the caller saw), updates the row, writes the audit row and (for a revise) the
//      co-guard vote re-seed (done by a database trigger since #2272), all in one transaction (#2218). The reply is mapped to fixed sentences below.
//   3. The audit row lives in that same transaction; there is no second call.
//
// A reverting transition of a request that already materialized a movement (an admin's cancel / undo-approval) passes `restoreGuard`:
// the status UPDATE, the audit row AND the guard's restore then run as ONE database transaction (gm_revert_request_bound: the guard and the restore store are
// derived in the database from the request, never sent), so
// a closed-store refusal leaves the request exactly as it was and the action can simply be retried (#1778, R1-B1).
//
// Intentionally NOT here: notification fan-out. Callers wire that up after
// transitionStatus returns ok=true so the audit row commits first; that
// way a failed notification never rolls back the state change.
//
// This file is NOT marked `'use server'`. It's a server-side helper called
// from server actions, not a server action itself — and `'use server'`
// would forbid the synchronous `isAllowedTransition` export that the unit
// test depends on. Server-only execution is enforced naturally by importing
// `@/lib/supabase/server`, which pulls in `next/headers` and blows up in
// any client bundle.

import { createClient } from '@/lib/supabase/server'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { mapRestoreReply, type RestoreOutcome } from '@/lib/movements/restore-reply'
import { LICENCE_UNDO_REFUSED_MESSAGE } from '@/lib/movements/licence-gate'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/status-transitions'
import { isDefiniteDbRejection, isRolledBackDbError } from '@/lib/movements/commit-messages'
import type { ApprovalSnapshot } from './approval-snapshot'
import type { RequestStatus, ActorRole } from './types'

const ALLOWED: Record<RequestStatus, ReadonlySet<RequestStatus>> = {
  pending:   new Set<RequestStatus>(['approved', 'flagged', 'cancelled']),
  flagged:   new Set<RequestStatus>(['pending', 'cancelled']),
  // approved → pending is the admin "undo my approval" path. The materialized
  // movement (if any) is deleted by unapproveRequest, employees.status reverts
  // to on_duty, and approved_at/approved_by are cleared so the row genuinely
  // looks pending again. approved → flagged is intentionally NOT allowed —
  // to flag an already-approved request, move back to pending first.
  approved:  new Set<RequestStatus>(['pending', 'cancelled']),
  cancelled: new Set<RequestStatus>(),
}

export function isAllowedTransition(from: RequestStatus, to: RequestStatus): boolean {
  return ALLOWED[from]?.has(to) ?? false
}

export type TransitionArgs = {
  requestId: string
  fromStatus: RequestStatus
  toStatus: RequestStatus
  actorId: string | null               // null when cron is the actor
  actorRole: ActorRole
  reason?: string | null
  /** The materialized-movement link the caller READ before deciding (null = it read none). The plain path sends it in p_expected, so a
   *  cancel / undo-approval decided on a stale read cannot commit on top of a materialize that stamped the link in between (R1-F1: the
   *  status stays 'approved' through a materialize, so the status check alone does not notice); the SQL answers request_changed and the
   *  retry re-reads the link and takes the restore path. Omitted (undefined) = not compared: the pending / flagged transitions, where no
   *  materialize can have happened. The restoreGuard path sends it as p_expected_movement_id: the RPC restores and deletes only that movement, and refuses (request_state)
   *  when the request links another by then (R3-B1: cancel -> re-approve -> re-post). */
  materializedMovementId?: string | null
  /** The raw start_date / end_date / reason the caller READ before deciding. REQUIRED for an approve and for a revise (a transition that
   *  carries `edit`): the SQL refuses the write (request_changed) when the locked row differs. Not needed by the other transitions. */
  expected?: ApprovalSnapshot
  /** The filer's new values on a flagged -> pending revise (rides the same RPC as the status change). */
  edit?: ApprovalSnapshot
  /** Transfer approvals: the destination store, written by the same RPC call as the status change. */
  adminAssignedDetachmentId?: string | null
  /** A Deployment editor's reason for approving a transfer of a person whose security licence is expired / missing, or for completing the
   *  restore of such a person on a cancel / undo-approval (plan 2026-11-17-licence-duty-block, O5 / O8). Forwarded to SQL only
   *  (`update.licence_override_reason` on the approve edge, `p_licence_override_reason` on the restore wrapper); there is NO authority check
   *  here: the database validates the editor and snapshots atomically, a reason from anyone else changes nothing. */
  licenceOverrideReason?: string
  /** Restore the subject guard in the SAME transaction as the status change (cancel / undo-approval of a materialized request, admin
   *  only). `restoreDet` is the requester's home store for a transfer (`restoreDetGiven` true), else the guard keeps their own store. */
  restoreGuard?: {
    guardId: string
    restoreDet: string | null
    restoreDetGiven: boolean
    /** The admin's "restore without a store" answer to a closed-store refusal. */
    unassignIfStoreClosed: boolean
  }
}

/** `restore` is set only when `restoreGuard` was passed. On ok: `done` (the guard was restored) or `guard_out` (the guard is
 *  permanently out and was left alone; the request change still committed). On a failure it is the proof the request did NOT change:
 *  `store_closed` (the closed-store refusal), `busy`, `refused`, or `unknown` (a lost reply: the change MAY have committed). */
export type TransitionResult =
  | { ok: true; requestId: string; restore?: RestoreOutcome }
  | { ok: false; error: string; restore?: RestoreOutcome }

/** Audit reasons that START with "materialization ..." / "materialisation ..." are reserved for the definer cron / materialize code: the
 *  guard_request_audit INSERT policy (20261208100000) refuses them for every signed-in user, and the cron reads them as "already handled".
 *  The SQL test is `reason ~* '^\s*materiali[sz]ation\M'`. This JS twin is deliberately a strict SUPERSET: it strips ALL leading non-letters
 *  (not just white space, so U+0085 / U+00A0 / punctuation prefixes are caught too) and uses a Unicode-aware end-of-word, so anything the
 *  policy would refuse is refused here first, before any write. */
export function isReservedAuditReason(reason: string | null | undefined): boolean {
  if (!reason) return false
  return /^materiali[sz]ation(?![\p{L}\p{N}_])/iu.test(reason.replace(/^[^\p{L}]*/u, ''))
}

export const RESERVED_REASON_MESSAGE = 'Reasons starting with "materialization" are reserved for system notes — please reword.'

/** gm_revert_request_bound answered link_unproven / link_ambiguous: the linked movement cannot be proven to belong to this request; nothing was changed. */
export const REQUEST_LINK_UNPROVEN_MESSAGE =
  "This request's linked movement can't be proven to belong to it, so nothing was changed. Ask a super admin to confirm the link."
/** 55000 from gm_revert_request_bound: the guard, the request or the movement changed during the call; the transaction rolled back. */
export const REVERT_CHANGED_DURING_CALL_MESSAGE =
  'This request or the guard was changed at the same moment — nothing was changed. Refresh the page and try again.'

export const REVERT_OUTCOME_UNKNOWN_MESSAGE = 'The request may or may not have changed — refresh the page and check before trying again.'

/** guard_request_transition answered request_changed: the dates / reason (or the movement link) differ from what the caller read. */
export const REQUEST_CHANGED_MESSAGE = 'This request was changed after you opened it. Refresh to see the latest dates and reason, then try again.'
/** The request's guard was already moved (a materialized movement exists); only an admin's cancel (the restore path) can undo it. */
export const ALREADY_MOVED_MESSAGE = "This guard has already been moved. Ask an admin to cancel the request; an admin's cancel puts the guard back."
/** 42501: the row policy, the filer guard trigger or the audit policy refused the write. */
export const REQUEST_NOT_ALLOWED_MESSAGE = 'You are not allowed to make this change — nothing was changed.'
/** 55P03 / 40P01 (and the other proven rollbacks): the request row's lock could not be taken in time; nothing was saved. */
export const REQUEST_BUSY_MESSAGE = 'This request is being updated by someone else — nothing was saved. Try again in a minute.'

/** A vote UPDATE failed (or its re-read did) and the vote was NOT written, as far as the reply proves. */
export const VOTE_READ_FAILED_MESSAGE = 'Could not record your vote — nothing was changed. Please try again.'
/** A vote UPDATE whose outcome the reply does not prove (a lost reply, a gateway error, an error with no database code). */
export const VOTE_MAYBE_SAVED_MESSAGE = 'Your vote may already be saved — check the votes below before voting again.'

type RpcFailure = { code?: unknown } | null | undefined

/** Fixed user text for a failed guard_request_transition / guard_request_file call (the SQL aborts the whole call: nothing was written,
 *  except a reply that proves nothing, which says so). Logs a constant plus the SQLSTATE only (h14), never the database text. */
export function requestWriteFailureMessage(error: RpcFailure, status: number | null | undefined): string {
  const code = typeof error?.code === 'string' ? error.code : undefined
  if (status === 0) {
    console.error('[guard-requests] request write reply lost', { code })
    return REVERT_OUTCOME_UNKNOWN_MESSAGE
  }
  if (code === '42501') return REQUEST_NOT_ALLOWED_MESSAGE
  if (isRolledBackDbError(error)) return REQUEST_BUSY_MESSAGE
  console.error('[guard-requests] request write failed', { code })
  return isDefiniteDbRejection(error, status) ? COMMIT_REFUSED_MESSAGE : REVERT_OUTCOME_UNKNOWN_MESSAGE
}

/** Fixed user text for a failed co-guard vote UPDATE, in the order the reply can be trusted (Codex R2-4: PostgREST returns 55P03 / 40P01 with
 *  a 5xx status): (1) status 0 = the reply was lost, unknown; (2) a proven rollback code (55P03 / 40P01 / ...) = busy, whatever the status;
 *  (3) 42501 or another definite 4xx-with-code refusal = nothing was changed; (4) anything else (another 5xx, a gateway reply, no code) =
 *  unknown. Logs a constant plus request id, code and status only (h14), never the database text. */
export function voteWriteFailure(
  error: RpcFailure,
  status: number | null | undefined,
  requestId: string,
): { error: string; outcomeUnknown?: true } {
  const code = typeof error?.code === 'string' ? error.code : undefined
  console.error('[guard-requests] vote write failed', { request_id: requestId, code, status: typeof status === 'number' ? status : undefined })
  if (status === 0) return { error: VOTE_MAYBE_SAVED_MESSAGE, outcomeUnknown: true }
  if (isRolledBackDbError(error)) return { error: REQUEST_BUSY_MESSAGE }
  if (code === '42501' || isDefiniteDbRejection(error, status)) return { error: VOTE_READ_FAILED_MESSAGE }
  return { error: VOTE_MAYBE_SAVED_MESSAGE, outcomeUnknown: true }
}

function stateConflict(requestId: string, fromStatus: RequestStatus): string {
  return `Request ${requestId} is not in ${fromStatus} state (concurrent update?)`
}

/** Reads the reply of guard_request_transition: {status:'ok'} | {status:'conflict', reason}. */
function mapTransitionReply(
  reply: { data: unknown; error: RpcFailure; status: number | null | undefined },
  requestId: string,
  fromStatus: RequestStatus,
): TransitionResult {
  if (reply.error) return { ok: false, error: requestWriteFailureMessage(reply.error, reply.status) }
  const d = reply.data
  if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
    const r = d as Record<string, unknown>
    if (r.status === 'ok') return { ok: true, requestId }
    if (r.status === 'conflict') {
      if (r.reason === 'request_state' || r.reason === 'not_found') return { ok: false, error: stateConflict(requestId, fromStatus) }
      if (r.reason === 'request_changed') return { ok: false, error: REQUEST_CHANGED_MESSAGE }
      if (r.reason === 'already_moved') return { ok: false, error: ALREADY_MOVED_MESSAGE }
    }
  }
  console.error('[guard-requests] unreadable transition reply', { request_id: requestId })
  return { ok: false, error: REVERT_OUTCOME_UNKNOWN_MESSAGE }
}

/** The p_expected object: the snapshot the caller read plus (when given) the materialized-movement link it read. */
function expectedOf(args: Pick<TransitionArgs, 'expected' | 'materializedMovementId'>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(args.expected ?? {}) }
  if (args.materializedMovementId !== undefined) out.materialized_movement_id = args.materializedMovementId
  return out
}

export async function transitionStatus(args: TransitionArgs): Promise<TransitionResult> {
  if (!isAllowedTransition(args.fromStatus, args.toStatus)) {
    return { ok: false, error: `Illegal transition: ${args.fromStatus} → ${args.toStatus}` }
  }

  // A reserved reason would be refused by the audit insert policy AFTER the status UPDATE committed (the plain path is not atomic), and on
  // the restore path would roll the whole restore back: refuse it up front, before any write.
  if (isReservedAuditReason(args.reason)) return { ok: false, error: RESERVED_REASON_MESSAGE }

  // Rate limit: 300/hr per user. Skip for cron transitions (system actor).
  // Gating here covers approve / flag / cancel / unapprove / resubmit since
  // they all route through transitionStatus per CLAUDE.md invariant #12.
  if (args.actorRole !== 'cron' && args.actorId) {
    const limit = await gate('guard_request_decision', `user:${args.actorId}`, {
      userId: args.actorId,
      resourceType: 'guard_request',
      resourceId: args.requestId,
    })
    if (!limit.allowed) {
      const err = rateLimitError(limit, 'guard_request_decision')
      return { ok: false, error: err.message }
    }
  }

  const supabase = await createClient()
  const now = new Date().toISOString()

  const update: Record<string, unknown> = { status: args.toStatus }
  if (args.toStatus === 'approved') {
    update.approved_at = now
    update.approved_by = args.actorId
  }
  if (args.toStatus === 'flagged') {
    update.flagged_at = now
    update.flagged_by = args.actorId
    update.admin_note = args.reason ?? null
  }
  if (args.toStatus === 'cancelled') {
    update.cancelled_at = now
    update.cancelled_by = args.actorId
    update.cancelled_actor_role = args.actorRole === 'cron' ? null : args.actorRole
  }
  // approved → pending (undo my approval): wipe the approval audit fields
  // so the row genuinely looks unreviewed again. The caller is responsible
  // for the materialized-movement rollback + clearing materialized_movement_id
  // (see unapproveRequest in actions.ts).
  if (args.fromStatus === 'approved' && args.toStatus === 'pending') {
    update.approved_at = null
    update.approved_by = null
  }
  // flagged → pending (admin un-flag, or supervisor resubmit via
  // reviseRequest): wipe the flag audit fields so the row genuinely looks
  // pending again — mirrors the approved → pending wipe above. admin_note
  // is deliberately KEPT: it doubles as the persistent "Remarks" column on
  // the admin queue, and the flag reason survives in guard_request_audit.
  if (args.fromStatus === 'flagged' && args.toStatus === 'pending') {
    update.flagged_at = null
    update.flagged_by = null
  }

  if (args.restoreGuard) return commitWithRestore(supabase, args, update)

  // Transfer approval: the destination rides the same call as the status change.
  if (args.toStatus === 'approved' && args.adminAssignedDetachmentId !== undefined) {
    update.admin_assigned_detachment_id = args.adminAssignedDetachmentId
  }
  if (args.toStatus === 'approved' && args.licenceOverrideReason?.trim()) {
    update.licence_override_reason = args.licenceOverrideReason.trim()
  }
  // A revise (flagged -> pending): the filer's new values ride the same call.
  if (args.edit) {
    update.start_date = args.edit.start_date
    update.end_date = args.edit.end_date
    update.reason = args.edit.reason
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const reply = await (supabase as any).rpc('guard_request_transition', {
    p_request_id: args.requestId,
    p_from_status: args.fromStatus,
    p_update: update,
    p_audit: { actor_role: args.actorRole, reason: args.reason ?? null },
    p_expected: expectedOf(args),
  })
  return mapTransitionReply(reply, args.requestId, args.fromStatus)
}

export type ReviseInPlaceArgs = {
  requestId: string
  actorId: string
  /** The filer's new values. */
  edit: ApprovalSnapshot
  /** The values the filer READ (raw columns): the SQL refuses the edit when the locked row differs. */
  expected: ApprovalSnapshot
  /** The audit reason ("edited in place ..."). */
  reason: string
}

/** The filer's edit of a PENDING request in place (pending -> pending, one audit row). Its own function so `isAllowedTransition` stays the
 *  pure status table; the same RPC, the same lock, the same reply mapping as every other write. */
export async function reviseInPlace(args: ReviseInPlaceArgs): Promise<TransitionResult> {
  const limit = await gate('guard_request_decision', `user:${args.actorId}`, {
    userId: args.actorId,
    resourceType: 'guard_request',
    resourceId: args.requestId,
  })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'guard_request_decision').message }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const reply = await (supabase as any).rpc('guard_request_transition', {
    p_request_id: args.requestId,
    p_from_status: 'pending',
    p_update: { start_date: args.edit.start_date, end_date: args.edit.end_date, reason: args.edit.reason },
    p_audit: { actor_role: 'supervisor', reason: args.reason },
    p_expected: { ...args.expected },
  })
  return mapTransitionReply(reply, args.requestId, 'pending')
}

/** The columns gm_revert_request_bound accepts in p_update (any other key is 22023): the database stamps cancelled_by / cancelled_actor_role
 *  itself from the session, so the caller's actor columns are never sent. */
const BOUND_UPDATE_KEYS = ['status', 'approved_at', 'approved_by', 'cancelled_at'] as const
function boundUpdate(update: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(BOUND_UPDATE_KEYS.filter((k) => k in update).map((k) => [k, update[k]]))
}

// The restoreGuard path: one RPC does the guard restore, the request's guarded UPDATE (id + expected status) and the audit insert.
// Anything but a done / guard_out reply means NOTHING was written, except `unknown` (a reply that proves nothing).
async function commitWithRestore(
  supabase: Awaited<ReturnType<typeof createClient>>,
  args: TransitionArgs,
  update: Record<string, unknown>,
): Promise<TransitionResult> {
  const g = args.restoreGuard!
  // The bound entry point takes NO guard, store target or actor: the database derives the guard (request.subject_guard_id), the restore store
  // (the request's own, transfers only) and the audit actor / role, and refuses any such key with 22023 (#2900 PR 4). The store the caller
  // read goes along as an EXPECTED value only (a veto: the locked request restores elsewhere -> conflict request_state, nothing written, R1-B3).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any).rpc('gm_revert_request_bound', {
    p_request_id: args.requestId,
    p_from_status: args.fromStatus,
    p_update: boundUpdate(update),
    p_audit: { reason: args.reason ?? null },
    p_unassign_if_store_closed: g.unassignIfStoreClosed,
    p_expected_movement_id: args.materializedMovementId ?? null,
    p_expected_restore_det: g.restoreDet,
    ...(args.licenceOverrideReason?.trim() ? { p_licence_override_reason: args.licenceOverrideReason.trim() } : {}),
  })
  if (!error && data && typeof data === 'object' && data.status === 'conflict' && data.reason === 'request_state') {
    // The same refusal the plain path gives; the SQL rolled the guard restore back with it.
    return { ok: false, error: stateConflict(args.requestId, args.fromStatus) }
  }
  const out = mapRestoreReply({ data, error, status })
  if (out.kind === 'done' || out.kind === 'guard_out') return { ok: true, requestId: args.requestId, restore: out }
  console.error('[guard-request-revert] request not changed, the guard restore did not commit', {
    request_id: args.requestId, guardId: g.guardId, kind: out.kind, code: 'code' in out ? (out.code ?? undefined) : undefined,
  })
  const message =
    out.kind === 'busy' ? GUARD_RECORD_BUSY_MESSAGE
    : out.kind === 'link_unproven' ? REQUEST_LINK_UNPROVEN_MESSAGE
    : out.kind === 'refused' ? (out.code === 'P0002' ? GUARD_RECORD_NOT_UPDATED_MESSAGE : out.code === '55000' ? REVERT_CHANGED_DURING_CALL_MESSAGE : COMMIT_REFUSED_MESSAGE)
    : out.kind === 'unknown' ? REVERT_OUTCOME_UNKNOWN_MESSAGE
    : out.kind === 'licence' ? LICENCE_UNDO_REFUSED_MESSAGE   // the licence_unprovable reply / a raised EWL01: nothing was written, the request keeps its status
    : GUARD_RECORD_NOT_UPDATED_MESSAGE   // store_closed: the caller words it; anything else cannot come from this RPC
  return { ok: false, error: message, restore: out }
}
