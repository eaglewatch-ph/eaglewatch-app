'use server'

// app/dashboard/admin/deployment/guard-request/actions.ts
//
// Admin-only server actions for the Guard Request queue:
//
//   - approveRequest ({ request_id, admin_assigned_detachment_id? })
//   - flagRequest    ({ request_id, reason })
//   - unflagRequest  ({ request_id, reason? }) — admin counterpart of
//     flagRequest; returns a flagged request to pending.
//
// cancelRequest is shared (lives in lib/guard-requests/actions.ts) since
// both supervisor and admin can call it — see Task 18.
//
// Deviations from plan (Task 21):
//   - auth.getUser() and the request SELECT are parallelized via Promise.all
//     since they're independent.
//   - transitionStatus already gates against illegal transitions, so the
//     `req.status !== 'pending'` early-return is technically redundant. We
//     keep it for the friendlier error message ("Cannot approve a {status}
//     request" instead of "Illegal transition: {status} → approved").
//   - For transfer, admin_assigned_detachment_id rides the SAME
//     guard_request_transition call as the status change (one transaction,
//     one audit row), so there is no separate UPDATE.
//   - approveRequest requires `expected`: the raw start_date / end_date /
//     reason the admin saw. The RPC refuses the approval when the locked row
//     differs (request_changed), so an approval never lands on dates or a
//     reason that were edited after the admin opened the request.
//   - Notifications stay fire-and-forget per the repo's established
//     pattern (see lib/movements/submit.ts).

import { isLicenceBlockError, licenceBlockMessage, licenceRaisedMessage, normalizeLicenceReason, precheckLicencePosting, type LicenceBlockedState } from '@/lib/movements/licence-gate'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { transitionStatus } from '@/lib/guard-requests/status-transitions'
import { parseApprovalSnapshot, SNAPSHOT_MISSING_MESSAGE, type ApprovalSnapshot } from '@/lib/guard-requests/approval-snapshot'
import { fanOutNotifications } from '@/lib/guard-requests/notifications'
import { cancelRequest } from '@/lib/guard-requests/actions'
import { materializeErrorMessage } from '@/lib/guard-requests/materialize-errors'
import { GUARD_RECORD_BUSY_MESSAGE, isRolledBackDbError } from '@/lib/movements/commit-messages'
import { todayPHT } from '@/lib/datetime/pht'
import type { RequestType, SubmitResult } from '@/lib/guard-requests/types'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import {
  isRequestBlockedForTerminalGuard,
  terminalGuardRequestBlockMessage,
  REQUEST_TYPE_TO_MOVEMENT_TYPE,
} from '@/lib/quick-file/available-types'

// approveRequest / materializeNow / flagRequest / unflagRequest / postComment do
// NOT revalidatePath: every caller (the queue shell's optimistic runner,
// GuardRequestClient, the detail page's ActionConfirmDialog / DetailHeader /
// CommentThread, use-request-status-dispatch) router.refresh()es on success,
// which re-renders page + layouts once. Any revalidatePath in an action makes
// its own response carry a second full render of the route (CLAUDE.md,
// revalidatePath trap). No server cache sits under these pages to purge.

// Shared by approveRequest + materializeNow: returns a user-facing message when
// the subject guard's record is permanently out, else null. Both surfaces
// pre-validate (rather than letting the RPC's RAISE reach the user) so the
// wording matches every other terminal-guard refusal in the app — the same
// helper backs submitMovement, the daily-sheet importer, and request filing.
async function terminalGuardError(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  requestType: RequestType,
  subjectGuardId: string,
): Promise<string | null> {
  const { data: guard } = await sb
    .from('employees')
    .select('status')
    .eq('id', subjectGuardId)
    .maybeSingle()
  if (!isRequestBlockedForTerminalGuard(requestType, guard?.status)) return null
  return terminalGuardRequestBlockMessage(requestType, guard?.status)
}

export async function approveRequest(input: {
  request_id: string
  admin_assigned_detachment_id?: string | null
  /** REQUIRED: the raw start_date / end_date / reason the admin saw (never display-normalised values). */
  expected: ApprovalSnapshot
  /** A Deployment editor's reason for approving a transfer of a person whose security licence is expired / missing. Forwarded to
   *  guard_request_transition, which validates the editor and snapshots atomically; there is NO TS-side authority check beyond the prompt. */
  licenceOverrideReason?: string
  /** The editor chose to approve WITHOUT an override after the licence prompt (the nightly run will not post the guard until the licence is fixed). */
  skipLicenceOverride?: boolean
}): Promise<SubmitResult> {
  // requireAdmin() proves the role; requireSectionEdit is the classification
  // axis on top — neither is sufficient alone (requireSectionEdit waves every
  // non-admin through, and requireAdmin() admits an admin whose classification
  // is read-only here). 'deployment' because every caller of this file's
  // actions sits under /dashboard/admin/deployment/guard-request.
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  // Runtime check (the type does not hold across the server-action boundary): refused before any read or write.
  const expected = parseApprovalSnapshot(input.expected)
  if (!expected) return { ok: false, error: SNAPSHOT_MISSING_MESSAGE }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // Parallelize the user fetch + request fetch — they're independent.
  const [userRes, reqRes] = await Promise.all([
    sb.auth.getUser(),
    sb
      .from('guard_requests')
      .select('id, status, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, admin_note')
      .eq('id', input.request_id)
      .single(),
  ])
  const user = userRes.data?.user
  if (!user) return { ok: false, error: 'Not authenticated' }

  const req = reqRes.data
  if (!req) return { ok: false, error: 'Request not found' }
  if (req.status !== 'pending') {
    return { ok: false, error: `Cannot approve a ${req.status} request` }
  }
  if (req.request_type === 'transfer' && !input.admin_assigned_detachment_id) {
    return { ok: false, error: 'Destination detachment is required for Transfer approvals' }
  }

  // Terminal-status gate. A guard can go permanently out between filing and
  // approval, and an approval whose guard is terminal can never materialize —
  // `materialize_one_request()` refuses it, so approving would only park a
  // request that silently never fires. Refuse here so the admin finds out at
  // the click, not from a movement that never appears.
  const terminalErr = await terminalGuardError(sb, req.request_type, req.subject_guard_id)
  if (terminalErr) return { ok: false, error: terminalErr }

  // Licence duty block (friendly line only; SQL snapshots atomically): a Deployment editor approving a transfer of an expired / no-date person in
  // `enforce` is offered the reason box first. A non-editor (or report mode) approves as before: the nightly run blocks and notices. A pre-check
  // that cannot run never blocks an approval (it is not itself a posting).
  const licenceReason = normalizeLicenceReason(input.licenceOverrideReason)
  if (req.request_type === 'transfer' && !licenceReason && input.skipLicenceOverride !== true) {
    const pre = await precheckLicencePosting(sb, req.subject_guard_id, { status: 'on_duty', detachment_id: input.admin_assigned_detachment_id })
    if (pre.ok && pre.check.enforced && pre.check.canOverride) {
      return {
        ok: false,
        error: `${licenceBlockMessage(pre.check.state as LicenceBlockedState, pre.check.date)}. Approve it with a reason, or approve without one: the nightly run will not post them until the licence is fixed.`,
        licenceBlocked: { unprovable: false, state: pre.check.state as LicenceBlockedState, date: pre.check.date, canOverride: true },
      }
    }
  }

  const result = await transitionStatus({
    requestId: input.request_id,
    fromStatus: 'pending',
    toStatus: 'approved',
    ...(req.request_type === 'transfer' && licenceReason ? { licenceOverrideReason: licenceReason } : {}),
    actorId: user.id,
    actorRole: 'admin',
    expected,
    // Transfer: the destination rides the same call as the status change.
    ...(req.request_type === 'transfer' ? { adminAssignedDetachmentId: input.admin_assigned_detachment_id ?? null } : {}),
  })
  if (!result.ok) return { ok: false, error: result.error }

  void fanOutNotifications(req, 'approved').catch(() => {})

  return { ok: true, data: { id: input.request_id } }
}

// Admin-triggered "Materialize now" — for the case where an approved
// request's start_date has arrived but cron hasn't run yet (e.g. admin
// approves at 11am, cron next fires at 00:00 PHT). The actual work
// lives in the SQL helper materialize_one_request(uuid) which is also
// driven by the cron loop — see migration 20260518101200. We
// pre-validate here so the user sees friendly errors instead of raw
// RAISE EXCEPTION text from the function.
export async function materializeNow(input: {
  request_id: string
}): Promise<SubmitResult> {
  // See approveRequest for why this pairing and this section key.
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  const { data: req, error: fetchErr } = await sb
    .from('guard_requests')
    .select('id, status, start_date, end_date, materialized_movement_id, request_type, subject_guard_id, filing_supervisor_id, detachment_id')
    .eq('id', input.request_id)
    .single()
  if (fetchErr) return { ok: false, error: fetchErr.message }
  if (!req) return { ok: false, error: 'Request not found' }
  if (req.status !== 'approved') {
    return { ok: false, error: `Can't start a ${req.status} request` }
  }
  if (req.materialized_movement_id) {
    return { ok: false, error: 'Already started' }
  }
  // PHT-today gate. materialize_one_request refuses an early post too (EWT06, #2647, mapped by materializeErrorMessage below); this pre-read
  // stays so the admin gets the sentence without a database round trip.
  const today = todayPHT()
  if (req.start_date > today) {
    return {
      ok: false,
      error: `Can't start this request before its start date (${req.start_date}); today is ${today}`,
    }
  }

  // Terminal-status gate — mirrors the hard block inside
  // materialize_one_request() so the admin gets the standard wording instead of
  // raw RAISE EXCEPTION text (SQLSTATE EWT01).
  const terminalErr = await terminalGuardError(sb, req.request_type, req.subject_guard_id)
  if (terminalErr) return { ok: false, error: terminalErr }

  const { error: rpcErr } = await sb.rpc('materialize_one_request', {
    p_request_id: input.request_id,
    p_actor_role: 'admin',
  })
  if (rpcErr) {
    // EWT02: the transfer's target store has closed (3b-1 B8), built from the parsed DETAIL; EWT03: the request changed while the call waited
    // (cancelled / un-approved / already materialized, #2131); EWT04: the target store's row stayed locked past 5 s (busy, retry); EWT06: the start date
    // moved or the clock passed midnight between the pre-read and the call (#2647). Fixed sentences, never the raw message; nothing was written in any of them.
    const refusal = materializeErrorMessage(rpcErr)
    if (refusal) return { ok: false, error: refusal }
    // EWL01 (the expired-licence duty block, enforce mode): the transfer would post a person whose security licence is expired / missing and no
    // valid override is on file. The trigger's own fixed sentence ("Licence expired on …" / "No licence expiry date on file"); nothing was written.
    if (isLicenceBlockError(rpcErr)) return { ok: false, error: licenceRaisedMessage(rpcErr) }
    // The RPC takes the store lock through gm_closed_store_conflict (bounded at 5 s): a store termination holding it, a deadlock or a
    // timeout aborts the transaction (55P03 / 40P01 / 40001 / 57014), so nothing was saved. Fixed busy sentence, never the database text.
    if (isRolledBackDbError(rpcErr)) return { ok: false, error: GUARD_RECORD_BUSY_MESSAGE }
    return { ok: false, error: rpcErr.message }
  }

  // The RPC no longer inserts the subject-guard notification (moved out so
  // the kind routes via the registry) — every materialize_one_request caller
  // fires it. Same payload shape the SQL used ({ movement_type }).
  void fanOutNotifications(req, 'materialized', {
    actorRole: 'admin',
    extraPayload: { movement_type: REQUEST_TYPE_TO_MOVEMENT_TYPE[req.request_type as RequestType] },
  }).catch(() => {})

  return { ok: true, data: { id: input.request_id } }
}

export async function flagRequest(input: {
  request_id: string
  reason: string
}): Promise<SubmitResult> {
  // See approveRequest for why this pairing and this section key.
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!input.reason?.trim()) {
    return { ok: false, error: 'A reason is required to send a request back for changes' }
  }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  const [userRes, reqRes] = await Promise.all([
    sb.auth.getUser(),
    sb
      .from('guard_requests')
      .select('id, status, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, admin_note')
      .eq('id', input.request_id)
      .single(),
  ])
  const user = userRes.data?.user
  if (!user) return { ok: false, error: 'Not authenticated' }

  const req = reqRes.data
  if (!req) return { ok: false, error: 'Request not found' }
  if (req.status !== 'pending') {
    return { ok: false, error: `Can't send back a ${req.status} request for changes` }
  }

  const result = await transitionStatus({
    requestId: input.request_id,
    fromStatus: 'pending',
    toStatus: 'flagged',
    actorId: user.id,
    actorRole: 'admin',
    reason: input.reason,
  })
  if (!result.ok) return { ok: false, error: result.error }

  // Inject the just-set admin_note into the in-memory req so the
  // `request_flagged` email body includes the reason.
  void fanOutNotifications({ ...req, admin_note: input.reason }, 'flagged').catch(() => {})

  return { ok: true, data: { id: input.request_id } }
}

// Admin un-flag: return a flagged request to pending without requiring the
// filing supervisor to resubmit. Counterpart of unapproveRequest (approved →
// pending); flagged rows are never materialized so there is no rollback leg.
export async function unflagRequest(input: {
  request_id: string
  reason?: string | null
}): Promise<SubmitResult> {
  // See approveRequest for why this pairing and this section key.
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  const [userRes, reqRes] = await Promise.all([
    sb.auth.getUser(),
    sb
      .from('guard_requests')
      .select('id, status, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, admin_note')
      .eq('id', input.request_id)
      .single(),
  ])
  const user = userRes.data?.user
  if (!user) return { ok: false, error: 'Not authenticated' }

  const req = reqRes.data
  if (!req) return { ok: false, error: 'Request not found' }
  if (req.status !== 'flagged') {
    return { ok: false, error: `Only flagged requests can be returned to Pending (current status: ${req.status})` }
  }

  const result = await transitionStatus({
    requestId:  input.request_id,
    fromStatus: 'flagged',
    toStatus:   'pending',
    actorId:    user.id,
    actorRole:  'admin',
    reason:     input.reason ?? null,
  })
  if (!result.ok) return { ok: false, error: result.error }

  // Same notification choice as unapproveRequest: reuse the existing
  // 'resubmitted' kind — the request is back in pending awaiting review.
  void fanOutNotifications(req, 'resubmitted', { datesChanged: false }).catch(() => {})

  return { ok: true, data: { id: input.request_id } }
}

/**
 * Bulk transition a list of guard_requests. Mirrors GM's
 * bulkTransitionMovements: iterates the ids and dispatches to the matching
 * per-row action (approveRequest / flagRequest / cancelRequest / unflagRequest),
 * returning a per-row result array so the caller can surface partial failures.
 *
 * Approve excludes transfer-type requests — transfers require an admin-
 * assigned destination detachment, which isn't a bulk-decidable input. The
 * shell's `incompatibleKinds` already blocks the button when a transfer row
 * is selected, but we also early-out here defensively for any caller that
 * skips the UI gate.
 *
 * Approve takes `expected` (id -> the raw snapshot the admin saw); approveRequest validates each one and the SQL refuses a row that changed.
 *
 * `toStatus: 'pending'` dispatches to unflagRequest (bulk un-flag). Reason is
 * optional there, same as cancel — unflagRequest itself validates each row is
 * currently 'flagged', so a mixed selection (e.g. pending + flagged rows) surfaces
 * accurate per-row errors instead of a blanket failure.
 */
export async function bulkTransitionRequests(input: {
  ids: string[]
  toStatus: 'approved' | 'flagged' | 'cancelled' | 'pending'
  reason?: string
  /** Approve only: the raw snapshot the admin saw, per id. An id without one fails its own row ("Refresh and select again"). */
  expected?: Record<string, ApprovalSnapshot>
}): Promise<
  | { ok: true; results: { id: string; ok: boolean; error?: string }[] }
  | { ok: false; error: string }
> {
  if (input.toStatus === 'flagged' && !input.reason?.trim()) {
    return { ok: false, error: 'Bulk flag requires a non-empty reason.' }
  }
  const ids = Array.from(new Set(input.ids.filter(Boolean)))
  if (ids.length === 0) return { ok: false, error: 'No requests selected.' }

  // See approveRequest for why this pairing and this section key.
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }

  const results: { id: string; ok: boolean; error?: string }[] = []
  for (const id of ids) {
    let r: SubmitResult
    if (input.toStatus === 'approved') {
      const snapshot = input.expected && Object.prototype.hasOwnProperty.call(input.expected, id) ? input.expected[id] : undefined
      r = snapshot === undefined
        ? { ok: false, error: SNAPSHOT_MISSING_MESSAGE }
        : await approveRequest({ request_id: id, expected: snapshot })
    } else if (input.toStatus === 'flagged') {
      r = await flagRequest({ request_id: id, reason: input.reason ?? '' })
    } else if (input.toStatus === 'pending') {
      r = await unflagRequest({ request_id: id, reason: input.reason ?? null })
    } else {
      r = await cancelRequest({ request_id: id, reason: input.reason ?? null })
    }
    if (r.ok) {
      results.push({ id, ok: true })
    } else {
      results.push({ id, ok: false, error: r.error })
    }
  }
  return { ok: true, results }
}

// Post a comment on a guard request. Shared between the admin detail
// page and (future) supervisor view — the action accepts either role.
// Authorisation: must be the filing supervisor OR a profile.roles
// admin. Anyone else gets rejected before the insert. We resolve role
// from the DB (not a cached prop) so a freshly-revoked admin can't post.
export async function postComment(input: {
  request_id: string
  body: string
}): Promise<SubmitResult> {
  const body = input.body?.trim() ?? ''
  if (!body) return { ok: false, error: 'Comment body is required' }
  // Soft length cap — long enough for a paragraph, short enough that a
  // pasted email body doesn't blow up the row size.
  if (body.length > 4000) return { ok: false, error: 'Comment is too long (max 4000 chars)' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // Parallel lookups: user identity, request's filing_supervisor_id,
  // and caller's profile.roles. All three feed the authorisation check
  // and none depends on the others.
  const userRes = await sb.auth.getUser()
  const user = userRes.data?.user
  if (!user) return { ok: false, error: 'Not authenticated' }

  const [reqRes, profileRes] = await Promise.all([
    sb.from('guard_requests').select('id, filing_supervisor_id').eq('id', input.request_id).single(),
    sb.from('profiles').select('roles, status').eq('id', user.id).single(),
  ])

  const req = reqRes.data as { id: string; filing_supervisor_id: string } | null
  if (!req) return { ok: false, error: 'Request not found' }

  const roles = activeRolesOf(profileRes.data)
  const isAdmin = isAdminRole(roles)
  const isOwner = req.filing_supervisor_id === user.id
  if (!isAdmin && !isOwner) {
    return { ok: false, error: 'Only the filing supervisor or an admin can comment' }
  }
  // isAdmin above proves the role for admin commenters (the filing supervisor
  // is authorized separately via isOwner); requireSectionEdit is the
  // classification axis on top — it only narrows admins with a deployment
  // write restriction, and returns { ok: true } for the non-admin owner path,
  // so it's safe to call unconditionally. 'deployment' — same calling page as
  // the rest of this file.
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  // Admin role wins for labelling — an admin who is also the filing
  // supervisor (unusual but possible) gets tagged as admin so the badge
  // reflects what authority their comment carries.
  const actorRole: 'supervisor' | 'admin' = isAdmin ? 'admin' : 'supervisor'

  const { error } = await sb.from('guard_request_comments').insert({
    request_id: input.request_id,
    author_id: user.id,
    author_role: actorRole,
    body,
  })
  if (error) return { ok: false, error: error.message }

  return { ok: true, data: { id: input.request_id } }
}
