'use server'

// Server-side entry point for filing a new Guard Request. The supervisor
// (or admin) submits the form; we validate the shape, then ONE call to
// guard_request_file inserts the row and its audit row in a single transaction (#2218); the co-guard vote rows are seeded by a database
// trigger on the insert (#2272); then we fan out notifications.
//
// Notes on the deviations from the plan:
//   - requireSupervisorOrAdmin returns a SupervisorPortalAccess object on
//     success and throws on Forbidden (or redirects to /login on no user),
//     so a bare `if (!access)` check would never fire. We still call it
//     for its side effects (role gate + redirect), and don't bother with
//     a null check.
//   - transitionStatus isn't called from this action — the initial insert
//     writes `status='pending'` directly, with no from_status; the audit
//     row (null -> pending) is written by guard_request_file itself.
//   - No co-guard list is looked up or sent: the database derives the
//     co-guards itself (the RPC ignores `p_coguards` since #2272), so a
//     request can never exist without its vote rows nor with a falsified set.
//   - Notifications use the repo's established fire-and-forget pattern
//     (`void fn().catch(() => {})`) — same as lib/movements/submit.ts'
//     logAuditEvent call. Notifications shouldn't block the response, and
//     Next.js server actions don't have a clean post-response hook.
//   - cancelRequest / unapproveRequest do NOT revalidatePath: every caller
//     (admin Guard Requests queue + detail page, use-request-status-dispatch,
//     GuardRequestsRowActions) router.refresh()es on success, and a
//     revalidatePath here would render the route a second time per click
//     (CLAUDE.md, revalidatePath trap). submitGuardRequest / reviseRequest
//     keep theirs — their form callers do not refresh.

import { normalizeLicenceReason } from '@/lib/movements/licence-gate'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSupervisorOrAdmin, assertDetachmentAccess } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { fanOutNotifications } from './notifications'
import {
  transitionStatus, reviseInPlace, requestWriteFailureMessage, voteWriteFailure, ALREADY_MOVED_MESSAGE, REQUEST_CHANGED_MESSAGE, REQUEST_BUSY_MESSAGE, VOTE_READ_FAILED_MESSAGE,
} from './status-transitions'
import { approvalSnapshotOf } from './approval-snapshot'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isUuid } from '@/lib/uuid'
import {
  isRequestBlockedForTerminalGuard,
  terminalGuardRequestBlockMessage,
} from '@/lib/quick-file/available-types'
import type { RequestType, SupervisorRecommendation, SubmitResult, CoguardVote } from './types'
import { addDaysPHT } from '@/lib/datetime/pht'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { closedStoreMessage, restoredWithoutStoreFollowUp, type StoreClosedInfo } from '@/lib/movements/closed-store'
import type { RestoreOutcome } from '@/lib/movements/restore-reply'

const VOTING_CLOSED_MESSAGE = 'Voting is closed for this request, or you are not one of its co-guards.'
const INVALID_VOTE_REQUEST_MESSAGE = 'This request could not be found. Please reload the page and try again.'
const INVALID_EXPECTED_MOVEMENT_MESSAGE = 'This request could not be checked. Please reload the page and try again.'
const INVALID_VOTE_MESSAGE = 'Could not record your vote — nothing was changed. Please choose agree or disagree and try again.'
const COGUARD_VOTES: readonly string[] = ['agree', 'disagree', 'no_response']
/** guard_request_file answered without a row: the filing may or may not have been saved. */
const FILING_UNREADABLE_MESSAGE = 'The request may or may not have been filed — check the requests list before trying again.'

export type SubmitGuardRequestInput = {
  request_type: RequestType
  subject_guard_id: string
  detachment_id: string
  start_date: string                  // YYYY-MM-DD
  end_date: string | null             // null for Transfer; auto-set for Swap/Consec
  date_submitted: string              // YYYY-MM-DD
  reason: string
  // type-specific
  location_during_leave?: string | null
  request_letter_url: string          // required for all
  proof_ticket_url?: string | null    // VL optional, others empty
  guard_address_changed?: boolean | null
  guard_new_address?: string | null
  guard_performance_rating?: number | null
  unused_recruit_benefit?: string | null
  supervisor_recommendation: SupervisorRecommendation
  supervisor_reason: string | null
  supervisor_remarks: string | null
}

export async function submitGuardRequest(input: SubmitGuardRequestInput): Promise<SubmitResult> {
  // Role gate: throws on forbidden, redirects on no user. Return shape is
  // a SupervisorPortalAccess object, never falsy — see lib/auth.ts.
  const access = await requireSupervisorOrAdmin()

  // Validate type-specific shape.
  // Proof of return ticket is OPTIONAL for Vacation Leave (not all leaves
  // involve travel) — accept whatever the form sends, including null.
  if (input.request_type === 'consecutive_day_off') {
    // Server-side gate: detachment must allow consec-DO
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: det } = await (supabase as any)
      .from('detachments')
      .select('allows_consecutive_do')
      .eq('id', input.detachment_id)
      .single()
    if (!det?.allows_consecutive_do) {
      return { ok: false, error: 'This detachment does not allow consecutive day-off requests' }
    }
  }
  // Transfer requests have no end_date. Accept both null and undefined
  // from the caller — only reject if the caller passes a real date.
  if (input.request_type === 'transfer' && input.end_date != null) {
    return { ok: false, error: 'Transfer requests have no end_date' }
  }

  // Validate recommendation gates reason
  if ((input.supervisor_recommendation === 'no' || input.supervisor_recommendation === 'for_revision') &&
      !input.supervisor_reason) {
    return { ok: false, error: 'Supervisor reason is required when recommending No or For Revision' }
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Rate limit: shares guard_request_decision bucket (300/hr per user).
  // Submission + decision share the quota — a supervisor with many in-flight
  // requests can submit + decide up to 300 total ops per hour.
  const limit = await gate('guard_request_decision', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'guard_request',
  })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'guard_request_decision').message }

  // Terminal-status gate — applies to admins too, so it sits ahead of the
  // non-admin scope block (which reuses this same row). The subject guard's
  // record being permanently out means the request could never materialize:
  // `materialize_one_request()` refuses it, so approving one would only park a
  // request that silently never fires. Reject it at the door instead.
  // The supervisor form's EmployeePicker already hides terminal guards
  // (activeOnly defaults true) — this is the server-side backstop.
  const { data: subjectGuard } = await sb
    .from('employees')
    .select('detachment_id, status')
    .eq('id', input.subject_guard_id)
    .maybeSingle()
  if (isRequestBlockedForTerminalGuard(input.request_type, subjectGuard?.status)) {
    return {
      ok: false,
      error: terminalGuardRequestBlockMessage(input.request_type, subjectGuard?.status),
    }
  }

  // Scope check (non-admins only): supervisor must own the detachment
  // they're filing against AND the guard must belong to that detachment.
  // Admins can file on behalf of anyone — they bypass both checks, except
  // that a swap / consecutive day-off needs the guard's own store for EVERY
  // role (the database trigger refuses a mismatch with 42501, which would
  // read as a generic "not allowed"): say what is wrong instead.
  // Pattern mirrors lib/dtr-scope.ts: match employees via user_id OR any
  // uuid in linked_user_ids (multi-account support).
  if (
    access.isAdmin
    && (input.request_type === 'swap_day_off' || input.request_type === 'consecutive_day_off')
    && (!subjectGuard || subjectGuard.detachment_id !== input.detachment_id)
  ) {
    return { ok: false, error: 'Forbidden: guard is not assigned to this detachment' }
  }
  if (!access.isAdmin) {
    const { data: emp } = await sb
      .from('employees')
      .select('id')
      .or(`user_id.eq.${user.id},linked_user_ids.cs.{${user.id}}`)
      .maybeSingle()
    if (!emp?.id) {
      return { ok: false, error: 'Forbidden: no employee record linked to this account' }
    }
    // Fetch all detachment scope rows for the supervisor so the error
    // distinguishes "no assignments at all" (data setup issue — admin
    // needs to seed the supervisor's scope rows) from "wrong detachment"
    // (supervisor is filing for a guard outside their scope). Cheap —
    // supervisors typically have a handful of scope rows.
    const { data: scopeRows } = await sb
      .from('detachment_supervisors')
      .select('detachment_id')
      .eq('employee_id', emp.id)
    const scopedDetachmentIds = (scopeRows ?? []).map((r: { detachment_id: string }) => r.detachment_id)
    if (scopedDetachmentIds.length === 0) {
      return { ok: false, error: 'Forbidden: your account is not assigned to any detachment as supervisor. Ask an admin to add you to detachment_supervisors.' }
    }
    if (!scopedDetachmentIds.includes(input.detachment_id)) {
      return { ok: false, error: 'Forbidden: you do not supervise this detachment' }
    }
    if (!subjectGuard || subjectGuard.detachment_id !== input.detachment_id) {
      return { ok: false, error: 'Forbidden: guard is not assigned to this detachment' }
    }
  }

  // Compute end_date for Swap/Consec
  const endDate =
    input.request_type === 'swap_day_off'        ? input.start_date :
    input.request_type === 'consecutive_day_off' ? addDaysPHT(input.start_date, 1) :
    input.end_date

  const insert: Record<string, unknown> = {
    request_type:              input.request_type,
    status:                    'pending',
    subject_guard_id:          input.subject_guard_id,
    filing_supervisor_id:      user.id,
    detachment_id:             input.detachment_id,
    start_date:                input.start_date,
    end_date:                  endDate,
    date_submitted:            input.date_submitted,
    reason:                    input.reason,
    location_during_leave:     input.location_during_leave ?? null,
    request_letter_url:        input.request_letter_url,
    proof_ticket_url:          input.proof_ticket_url ?? null,
    guard_address_changed:     input.guard_address_changed ?? null,
    guard_new_address:         input.guard_new_address ?? null,
    guard_performance_rating:  input.guard_performance_rating ?? null,
    unused_recruit_benefit:    input.unused_recruit_benefit ?? null,
    supervisor_recommendation: input.supervisor_recommendation,
    supervisor_reason:         input.supervisor_reason,
    supervisor_remarks:        input.supervisor_remarks,
  }

  // ONE transaction: the request, its null -> pending audit row and (by the seed trigger, for a swap / consecutive-DO request) its co-guard
  // vote rows commit together or not at all. The database derives the co-guards; none are sent.
  const { data: inserted, error, status: rpcStatus } = await sb.rpc('guard_request_file', {
    p_request: insert,
  })
  if (error) return { ok: false, error: retiredRefMessage(error) ?? requestWriteFailureMessage(error, rpcStatus) }
  if (!inserted || typeof inserted !== 'object' || typeof inserted.id !== 'string') {
    console.error('[guard-requests] unreadable filing reply')
    return { ok: false, error: FILING_UNREADABLE_MESSAGE }
  }

  // Fan out notifications (fire-and-forget: matches the repo's established
  // pattern from lib/movements/submit.ts — Next.js server actions don't
  // expose waitUntil, so we accept that notification failures may not
  // block the response. The DB writes that matter already committed.)
  void fanOutNotifications(inserted, 'filed').catch(() => {})

  revalidatePath('/dashboard/supervisors-portal/roster')
  revalidatePath('/dashboard/admin/deployment/guard-request')
  return { ok: true, data: { id: inserted.id } }
}

// Server-action wrapper around `getActiveVlForGuard`. Roster is a client
// component, so the lookup for the "Extend Vacation Leave" affordance has
// to go through a server action. Returns null when no matching approved +
// materialized VL exists (caller falls back to today + 1).
//
// Role gate: had no app-layer check at all (RLS partially mitigates, but
// this is still an open POST endpoint). Chose requireSupervisorOrAdmin()
// over the relationship-or-admin gate used in getVoteDetails/vote-queries.ts:
// this action's only caller is the supervisor roster's "Extend Vacation
// Leave" affordance (see comment above) — a supervisor-portal-only surface,
// not something a guard or co-guard is meant to hit directly — so the
// role gate matches the callers; a relationship check would be gating
// against a caller shape that doesn't exist here.
//
// Detachment-scope check: until now, once past the role gate, a supervisor
// could hand this action ANY guardId and get back that guard's active VL
// (end date + location-during-leave) regardless of whether the guard is
// assigned to a detachment the caller supervises — the role gate alone only
// proves "supervisor or admin", not "supervisor of THIS guard's site". We
// resolve the guard's current detachment_id and check it against the
// caller's assignments via assertDetachmentAccess (admin bypasses via a
// full detachmentIds list); an out-of-scope guard yields the same `null`
// the function already returns for "no active VL found" — no new shape.
export async function fetchActiveVlForGuard(guardId: string): Promise<{
  id: string
  end_date: string | null
  location_during_leave: string | null
} | null> {
  const access = await requireSupervisorOrAdmin()

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guard } = await (supabase as any)
    .from('employees')
    .select('detachment_id')
    .eq('id', guardId)
    .maybeSingle()
  if (!(await assertDetachmentAccess(access, guard?.detachment_id ?? null))) {
    return null
  }

  const { getActiveVlForGuard } = await import('./queries')
  return getActiveVlForGuard(guardId)
}

// Cancel a guard request from any non-terminal state (`pending`, `flagged`,
// or `approved`). If the request already materialized into a
// guard_movement_reports row, roll that back too — delete the movement
// and revert the guard's status to `on_duty`.
//
// Notes on deviations from plan code (lines 2174-2221):
//   - The plan re-reads `user` via `(supabase as any).auth.getUser()`
//     without role-gating. We do the same — `cancelRequest` is callable
//     by both supervisors (who own the request) and admins (who don't),
//     and the actor-role is derived from `filing_supervisor_id === user.id`.
//     RLS on guard_requests still enforces who can read/write.
//   - The materialized-rollback is fire-and-await (not fire-and-forget)
//     because we want the rollback to land before the response — the
//     supervisor revisiting the roster needs to see the guard back on duty.
//   - Notifications stay fire-and-forget per the established pattern.

export async function cancelRequest(input: {
  request_id: string
  reason?: string | null
  /** The admin's answer to the closed-store confirm ("restore the guard without a store"), sent only on the retry after `storeClosed`. */
  confirmClosedStore?: boolean
  /** A Deployment editor's reason for completing the restore of a person whose security licence is expired / missing (sent only on the retry
   *  after `licenceBlocked`; the database decides whether it counts). */
  licenceOverrideReason?: string
  /** The movement the admin was shown: a refusal (storeClosed / licenceBlocked) names it as `movementId`, and the retry sends it back, so a request re-linked to
   *  another movement meanwhile is refused (request_state) instead of having that one deleted (R4-B1). Omitted = the one read on this call. */
  expectedMovementId?: string | null
  /** The restore store the admin was shown (the `restoreDetachmentId` of the refusal that opened the prompt; none for a request that restores no store): a confirmation
   *  retry whose request now restores to another store is refused, not rolled back to it (#2900 PR 4, R1-B3). */
  expectedRestoreDetachmentId?: string | null
}): Promise<SubmitResult> {
  // Role gate first: throws on forbidden, redirects on no user. Gives us
  // the caller's roles so we can do the owner-or-admin check below.
  const access = await requireSupervisorOrAdmin()
  // Admin path only: the role gate above proves the role, the classification axis narrows an admin to Deployment editors (a read-only admin is
  // refused before any read or write). The filing supervisor's own cancel (non-admin) skips it.
  if (access.isAdmin) {
    const sectionGate = await requireSectionEdit('deployment')
    if (!sectionGate.ok) return { ok: false, error: sectionGate.error }
  }
  if (input.expectedMovementId != null && !isUuid(input.expectedMovementId)) return { ok: false, error: INVALID_EXPECTED_MOVEMENT_MESSAGE }
  if (input.expectedRestoreDetachmentId != null && !isUuid(input.expectedRestoreDetachmentId)) return { ok: false, error: INVALID_EXPECTED_MOVEMENT_MESSAGE }   // R2-B3: a runtime argument, never trusted to be a string
  if (isConfirmationRetry(input) && input.expectedMovementId == null) return { ok: false, error: REQUEST_CHANGED_MESSAGE }   // R5-B1

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  const { data: req } = await sb
    .from('guard_requests')
    .select('id, status, materialized_movement_id, subject_guard_id, request_type, filing_supervisor_id, detachment_id, start_date, end_date')
    .eq('id', input.request_id)
    .single()
  if (!req) return { ok: false, error: 'Request not found' }
  if (req.status === 'cancelled') return { ok: false, error: 'Already cancelled' }
  // The movement this call acts on: the one the admin was shown when a retry carries it (R4-B1), else the one just read.
  const expectedMovementId: string | null = input.expectedMovementId ?? req.materialized_movement_id ?? null
  const readRestoreDet = restoreDetOf(req)

  // Explicit owner-or-admin gate. Without this, any authenticated
  // supervisor could cancel any other supervisor's request.
  const isOwner = req.filing_supervisor_id === user.id
  const isAdmin = access.isAdmin
  if (!isAdmin && !isOwner) {
    return { ok: false, error: 'Only the filing supervisor or an admin can cancel' }
  }
  if (movementChanged(input.expectedMovementId, req.materialized_movement_id)) return { ok: false, error: REQUEST_CHANGED_MESSAGE }   // R5-S1: before the probe
  if (isConfirmationRetry(input) && restoreDetChanged(input.expectedRestoreDetachmentId, readRestoreDet)) return { ok: false, error: REQUEST_CHANGED_MESSAGE }   // R1-B3: the confirm was for another store

  // D1: a non-admin filer cannot cancel a request whose guard was already moved (the movement and the guard's record are admin-only
  // writes, so the cancel would commit the status and leave the guard moved). Refused up front, nothing written; the RPC and the filer
  // write trigger refuse it again.
  if (!isAdmin && req.materialized_movement_id) {
    return { ok: false, error: ALREADY_MOVED_MESSAGE }
  }

  // Actor-role drives audit + notification routing and is the cancelled_actor_role stamp. An admin's cancel is ALWAYS 'admin', also on a request
  // they filed themselves (owner decision 2026-12-13): the write trigger refuses any other stamp from a restricted admin.
  const actorRole: 'supervisor' | 'admin' = isAdmin ? 'admin' : 'supervisor'

  // Closed-store guard (#1778 Design 13): an ADMIN rolling back a materialized movement first asks, with nothing changed, whether
  // restoring the guard would put them on a store that has since closed. A non-admin owner of a materialized request was refused above.
  const adminRestore = isAdmin && !!req.materialized_movement_id
  const probe = adminRestore ? await probeRestoreTarget(sb, req) : null
  if (probe?.hit && input.confirmClosedStore !== true) {
    return { ok: false, error: closedStoreMessage(probe.hit), storeClosed: probe.hit, ...movementIdOf(expectedMovementId, readRestoreDet) }
  }

  // The admin's restore rides the SAME transaction as the status change (gm_revert_request_bound, via transitionStatus), so a
  // closed-store refusal at the lock leaves the request in its original status: the admin gets the storeClosed prompt and can retry.
  const result = await transitionStatus({
    requestId:  input.request_id,
    fromStatus: req.status,
    toStatus:   'cancelled',
    actorId:    user.id,
    actorRole,
    reason:     input.reason ?? null,
    materializedMovementId: expectedMovementId,   // R1-F1: a materialize that lands after this read refuses the plain UPDATE; R4-B1: a retry keeps the movement the admin was shown
    ...(adminRestore ? { restoreGuard: restoreGuardArgs(req, input.confirmClosedStore === true) } : {}),
    ...(adminRestore && normalizeLicenceReason(input.licenceOverrideReason) ? { licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason) } : {}),
  })
  if (!result.ok) {
    if (result.restore?.kind === 'store_closed') return { ...storeClosedRefusal(result.restore, probe?.guardName ?? null), ...movementIdOf(expectedMovementId, readRestoreDet) }
    if (result.restore?.kind === 'licence') return { ...licenceRefusal(result.error, result.restore.info), ...movementIdOf(expectedMovementId, readRestoreDet) }
    return { ok: false, error: result.error, ...(result.restore?.kind === 'unknown' ? { outcomeUnknown: true as const, ...movementIdOf(expectedMovementId, readRestoreDet) } : {}) }
  }

  // Materialized-movement rollback (admin only, inside the restore RPC): for a Transfer req.detachment_id is the requester's home
  // detachment, restored with the status. Only finishRevert's follow-up wording is left to do here.
  let finished: RevertFinish = {}
  if (adminRestore) {
    finished = await finishRevert({
      sb, req, requestId: input.request_id, kind: 'cancel', guardName: probe?.guardName ?? null, restore: result.restore,
    })
  }

  void fanOutNotifications(req, 'cancelled', { actorRole }).catch(() => {})

  return { ok: true, data: { id: input.request_id }, ...finished }
}

// Record a co-guard's vote on a swap/consec-DO request. The vote row must
// already exist — a database trigger seeds one row per eligible co-guard
// when the request is filed (and re-seeds on a date / store / subject
// change while it is open), so any vote update here is a 1-row UPDATE.
//
// Notes on deviations from plan code (lines 2614-2650):
//   - The plan's `.update()` doesn't check rowcount. If the vote row was
//     never seeded (e.g. caller passes a wrong request_id, or the user
//     isn't actually a co-guard for this request) the update silently
//     affects 0 rows. We mirror the optimistic-lock pattern from
//     transitionStatus: `.select('id')` on the update and return a
//     friendly error when nothing changed.
//   - The `emp` lookup is sequential by necessity (we need emp.id for the
//     update WHERE). The post-update req lookup is small enough that
//     parallelizing with revalidatePath isn't worth the wiring.
//   - We don't fan out for `no_response` — it isn't a meaningful event
//     for notifications. The vote row is still updated so the audit
//     trail shows the explicit no-response decision.

// authz-ok: self-scoped — the vote row is resolved to the caller's OWN employee
// record (matched on user_id or linked_user_ids, the multi-login pattern) and the
// update is filtered `.eq('coguard_id', emp.id)`, so a caller can only ever move
// their own vote on a request they were already seeded onto.
export async function voteOnRequest(input: {
  request_id: string
  vote: CoguardVote
}): Promise<SubmitResult> {
  // Server actions are public endpoints: the types are not enforced at runtime (R3-B1 / R3-F1). A request id must be a well-formed UUID and
  // is lower-cased ONCE here, so every spelling Postgres would resolve to the same request maps to ONE bucket key; the vote must be one of
  // the three known values (an omitted vote would make the .neq filter below match every row).
  if (!isUuid(input?.request_id)) return { ok: false, error: INVALID_VOTE_REQUEST_MESSAGE }
  if (!COGUARD_VOTES.includes(input.vote)) return { ok: false, error: INVALID_VOTE_MESSAGE }
  const requestId = input.request_id.toLowerCase()

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Look up the employee_id for this user — co-guard votes key on
  // employees.id, not auth.user.id. Match on either user_id or any uuid
  // in linked_user_ids (multi-account support, same pattern as
  // lib/dtr-scope.ts). Also grab full_name so the email template can
  // surface "<voter> agreed/disagreed" copy.
  const { data: emp } = await sb
    .from('employees')
    .select('id, full_name')
    .or(`user_id.eq.${user.id},linked_user_ids.cs.{${user.id}}`)
    .maybeSingle()
  if (!emp) return { ok: false, error: 'No employee record found for this user' }

  // The caller's own vote row, read FIRST (R3-F2): no row (not seeded / not a co-guard of this request) gets the closed / not-a-co-guard
  // sentence before any rate-limit bucket exists, so only seeded co-guards can ever create one. It also words a 0-row UPDATE below.
  const { data: previous, error: prevErr } = await sb
    .from('guard_request_coguard_votes')
    .select('vote')
    .eq('request_id', requestId)
    .eq('coguard_id', emp.id)
    .maybeSingle()
  if (prevErr) {
    console.error('[guard-requests] vote read failed', { request_id: requestId, code: prevErr.code ?? undefined })
    return { ok: false, error: VOTE_READ_FAILED_MESSAGE }
  }
  if (!previous) return { ok: false, error: VOTING_CLOSED_MESSAGE }

  // Rate limit (R1-F1 / R2-F1 / R3-F2): an outer per-user cap (the same shape transitionStatus uses) in front of a small per-user-AND-request
  // vote bucket. Every changed vote can fan out notifications to the supervisor and the admin pool, so flipping agree / disagree in a loop
  // must not flood them; the outer cap bounds how many request buckets one user can ever hold.
  const userLimit = await gate('guard_request_decision', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'guard_request',
  })
  if (!userLimit.allowed) return { ok: false, error: rateLimitError(userLimit, 'guard_request_decision').message }
  const limit = await gate('guard_request_vote', `user:${user.id}:req:${requestId}`, {
    userId: user.id,
    resourceType: 'guard_request',
    resourceId: requestId,
  })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'guard_request_vote').message }

  // The comparison is part of the write (R2-B1): the UPDATE only matches a row whose vote differs, so "did the vote change" is decided
  // atomically by the database and two racing calls can never both (or neither) notify. `.select('id')` after the update shows whether a
  // row changed (same pattern as transitionStatus's fromStatus guard); the closed state is still enforced by the vote policy.
  const { data: updated, error: updErr, status: updStatus } = await sb
    .from('guard_request_coguard_votes')
    .update({ vote: input.vote, voted_at: new Date().toISOString() })
    .eq('request_id', requestId)
    .eq('coguard_id', emp.id)
    .neq('vote', input.vote)
    .select('id')
  // A failed UPDATE is worded by what the reply proves (status 0 / a gateway error = the vote may be saved; 55P03 / 40P01 = busy, rolled back;
  // 42501 / a 4xx with a code = refused): never the database's own text.
  if (updErr) return { ok: false, ...voteWriteFailure(updErr, updStatus, requestId) }
  if (!updated || updated.length === 0) {
    // Nothing matched. The pre-read can be stale (R3-F3: an identical vote from another tab landed in between), so decide on a fresh read of
    // the caller's row: it already holds this vote -> saved, nothing to do and nobody to notify again. A failed re-read (#2276) changed
    // nothing (the UPDATE matched 0 rows). Otherwise the row is either frozen by a closed request or was just replaced by a re-seed (the
    // dates / store of the open request changed under the vote): the request's status tells them apart.
    const { data: now, error: nowErr } = await sb
      .from('guard_request_coguard_votes')
      .select('vote')
      .eq('request_id', requestId)
      .eq('coguard_id', emp.id)
      .maybeSingle()
    if (nowErr) {
      console.error('[guard-requests] vote re-read failed', { request_id: requestId, code: nowErr.code ?? undefined })
      return { ok: false, error: VOTE_READ_FAILED_MESSAGE }
    }
    if (now?.vote === input.vote) return { ok: true, data: { id: requestId } }
    if (!now) return { ok: false, error: VOTING_CLOSED_MESSAGE }
    // The co-guard cannot read guard_requests, so the status read runs with the service-role client; the vote row just read proves the
    // caller is a co-guard of THIS request, and the answer reveals only "open or not" (the two sentences below).
    const { data: reqNow, error: statusErr } = await createAdminClient()
      .from('guard_requests')
      .select('status')
      .eq('id', requestId)
      .maybeSingle()
    if (statusErr) {
      console.error('[guard-requests] vote request status read failed', { request_id: requestId, code: statusErr.code ?? undefined })
      return { ok: false, error: VOTE_READ_FAILED_MESSAGE }
    }
    if (reqNow?.status === 'pending' || reqNow?.status === 'flagged') return { ok: false, error: REQUEST_BUSY_MESSAGE }
    return { ok: false, error: VOTING_CLOSED_MESSAGE }
  }

  // The fan-out needs the request row, which the co-guard cannot read (guard_requests.scoped_read does not admit a co-guard), so the read
  // runs with the service-role client, AFTER the vote UPDATE succeeded: the vote row proves the caller is a seeded co-guard of THIS
  // request. Only the fan-out columns are selected (F7). Reached only when the UPDATE changed the vote. Skipped for `no_response`
  // (not a meaningful event).
  // 'voted_disagree' routes to supervisor+admin; 'voted' just supervisor.
  if (input.vote !== 'no_response') {
    const { data: req, error: reqErr } = await createAdminClient()
      .from('guard_requests')
      .select('id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, status')
      .eq('id', requestId)
      .maybeSingle()
    if (reqErr) {
      // The vote is saved; only the notification is lost. Constant message + code (h14 / h19).
      console.error('[guard-requests] vote notification read failed', { request_id: requestId, code: reqErr.code ?? undefined })
    } else if (req) {
      const event = input.vote === 'disagree' ? 'voted_disagree' : 'voted'
      void fanOutNotifications(req, event, { voterName: emp.full_name ?? undefined }).catch(() => {})
    }
  }

  revalidatePath('/dashboard/notifications')
  return { ok: true, data: { id: requestId } }
}

// Revise a Flagged OR Pending request that the supervisor owns. Updates
// the editable fields (start_date / end_date / reason) and:
//   - From flagged: transitions flagged → pending via the shared funnel
//     and fires the `resubmitted` notification fan-out (admin needs to
//     re-review).
//   - From pending: stays pending — supervisor is just fixing a typo or
//     date before admin has acted. Goes through reviseInPlace (the same
//     RPC, a pending→pending audit row) and skips notification fan-out
//     (admin sees the edit when they re-open the queue).
//
// Co-guard vote rows are re-seeded (by a database trigger, when the dates /
// store / subject of the open request change) if dates changed on a swap/consec-DO, regardless of source status — the
// original votes were tied to the prior dates and would be misleading.
//
// `resubmitFlaggedRequest` is re-exported as an alias below so the four
// form components don't need updating in lockstep.
//
// Phase 4 deviations from plan code (lines 2671-2729):
//   - Narrow input shape per the plan: start_date / end_date / reason
//     only. A supervisor who needs to amend recommendation or remarks
//     can Cancel + re-file instead. The shape can grow if real usage
//     demands it.
//   - The edit, the transition / audit row and the vote re-seed are ONE
//     RPC call (guard_request_transition), so there is nothing to order.
//   - revalidatePath fires for both the supervisor and admin surfaces.

// authz-ok: self-scoped — rejects unless `existing.filing_supervisor_id === user.id`,
// i.e. only the supervisor who filed the request may revise it. Backed at the DB
// layer by guard_requests' `scoped_update` RLS policy.
export async function reviseRequest(input: {
  request_id: string
  start_date: string
  end_date: string | null
  reason: string
}): Promise<SubmitResult> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // `reason` is read too: the whole snapshot (start_date, end_date, reason) goes to the RPC as p_expected, so an edit made on values that
  // changed since this read (another tab, an admin) is refused instead of overwriting them.
  const { data: existing } = await sb
    .from('guard_requests')
    .select('id, status, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, reason')
    .eq('id', input.request_id)
    .single()
  if (!existing) return { ok: false, error: 'Request not found' }
  if (existing.filing_supervisor_id !== user.id) {
    return { ok: false, error: 'Only the filing supervisor can revise this request' }
  }
  if (!['flagged', 'pending'].includes(existing.status)) {
    return { ok: false, error: `Can only revise flagged or pending requests (status: ${existing.status})` }
  }

  // For swap_day_off the end_date is derived from start_date; for
  // consecutive_day_off it's start_date + 1. Mirror submitGuardRequest's
  // logic so the supervisor doesn't need to send both fields.
  const endDate =
    existing.request_type === 'swap_day_off'        ? input.start_date :
    existing.request_type === 'consecutive_day_off' ? addDaysPHT(input.start_date, 1) :
    existing.request_type === 'transfer'            ? null :
    input.end_date

  const datesChanged =
    existing.start_date !== input.start_date || existing.end_date !== endDate

  // ONE call (one transaction, one row lock): the edit, the status change (flagged -> pending) or the edit-in-place audit row, and the
  // vote re-seed commit together or not at all.
  const snapshot = approvalSnapshotOf(existing)
  const edit = { start_date: input.start_date, end_date: endDate, reason: input.reason }
  if (existing.status === 'flagged') {
    // Resubmit semantics: status transition + notification fan-out.
    const result = await transitionStatus({
      requestId:  input.request_id,
      fromStatus: 'flagged',
      toStatus:   'pending',
      actorId:    user.id,
      actorRole:  'supervisor',
      reason:     null,
      expected:   snapshot,
      edit,
    })
    if (!result.ok) return { ok: false, error: result.error }
    void fanOutNotifications(existing, 'resubmitted', { datesChanged }).catch(() => {})
  } else {
    // Pending edit-in-place: no status change, but an audit row for traceability so the admin can see "supervisor edited this pending
    // request at <ts>". No notification fan-out — admin sees the new values when they next open the queue.
    const result = await reviseInPlace({
      requestId: input.request_id,
      actorId:   user.id,
      edit,
      expected:  snapshot,
      reason:    datesChanged ? 'edited in place (dates changed)' : 'edited in place',
    })
    if (!result.ok) return { ok: false, error: result.error }
  }

  revalidatePath('/dashboard/supervisors-portal/roster')
  revalidatePath('/dashboard/admin/deployment/guard-request')
  return { ok: true, data: { id: input.request_id } }
}

// Backwards-compat alias. The four form components import
// resubmitFlaggedRequest directly; keep the name resolving to the new
// generalized action so we don't churn four files for a rename.
export const resubmitFlaggedRequest = reviseRequest

// Admin "undo my approval" — moves an approved request back to pending,
// rolls back the materialized movement (if any), and reverts employees.status
// the same way cancelRequest does. Used when an admin clicks the Status pill
// on an Approved row and picks Pending. Returns whether the materialized
// rollback actually ran, so the caller can surface a "no movement to roll
// back" toast when the cron hadn't materialized the row yet.
//
// Why a new action (not piggybacking on cancelRequest): cancel is terminal;
// this is a re-queue. Different audit semantics, different notification
// fan-out ('unapproved' kind, not 'cancelled'), and the materialized_movement_id
// gets cleared on the request so the cron can re-materialize cleanly if the
// admin re-approves later.

export async function unapproveRequest(input: {
  request_id: string
  reason?: string | null
  /** The admin's answer to the closed-store confirm, sent only on the retry after `storeClosed`. */
  confirmClosedStore?: boolean
  /** See cancelRequest. */
  licenceOverrideReason?: string
  /** See cancelRequest. */
  expectedMovementId?: string | null
  /** See cancelRequest. */
  expectedRestoreDetachmentId?: string | null
}): Promise<
  | { ok: true; data: { id: string; rolledBack: boolean }; followUp?: string; restoredWithoutStore?: true; restoredStatus?: string; otherFollowUp?: string }
  | { ok: false; error: string; storeClosed?: StoreClosedInfo; outcomeUnknown?: true; licenceBlocked?: import('@/lib/movements/licence-gate').LicenceBlocked; movementId?: string; restoreDetachmentId?: string }
> {
  const access = await requireSupervisorOrAdmin()
  // Admin-only: supervisors can cancel their own requests but cannot undo
  // an admin's approval — that's a review-side decision.
  if (!access.isAdmin) {
    return { ok: false, error: 'Only an admin can undo an approval' }
  }
  // The classification axis on top of the role: an admin whose classification is read-only for Deployment cannot undo an approval.
  const sectionGate = await requireSectionEdit('deployment')
  if (!sectionGate.ok) return { ok: false, error: sectionGate.error }
  if (input.expectedMovementId != null && !isUuid(input.expectedMovementId)) return { ok: false, error: INVALID_EXPECTED_MOVEMENT_MESSAGE }
  if (input.expectedRestoreDetachmentId != null && !isUuid(input.expectedRestoreDetachmentId)) return { ok: false, error: INVALID_EXPECTED_MOVEMENT_MESSAGE }   // R2-B3: a runtime argument, never trusted to be a string
  if (isConfirmationRetry(input) && input.expectedMovementId == null) return { ok: false, error: REQUEST_CHANGED_MESSAGE }   // R5-B1

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  const { data: req } = await sb
    .from('guard_requests')
    .select('id, status, materialized_movement_id, subject_guard_id, request_type, filing_supervisor_id, detachment_id, start_date, end_date')
    .eq('id', input.request_id)
    .single()
  if (!req) return { ok: false, error: 'Request not found' }
  if (req.status !== 'approved') {
    return { ok: false, error: `Only approved requests can be undone (current status: ${req.status})` }
  }
  if (movementChanged(input.expectedMovementId, req.materialized_movement_id)) return { ok: false, error: REQUEST_CHANGED_MESSAGE }   // R5-S1 (see cancelRequest)
  const readRestoreDet = restoreDetOf(req)
  if (isConfirmationRetry(input) && restoreDetChanged(input.expectedRestoreDetachmentId, readRestoreDet)) return { ok: false, error: REQUEST_CHANGED_MESSAGE }   // R1-B3 (see cancelRequest)
  const expectedMovementId: string | null = input.expectedMovementId ?? req.materialized_movement_id ?? null   // R4-B1 (see cancelRequest)

  // Closed-store guard (#1778 Design 13): ask first, with nothing changed (see cancelRequest).
  const probe = req.materialized_movement_id ? await probeRestoreTarget(sb, req) : null
  if (probe?.hit && input.confirmClosedStore !== true) {
    return { ok: false, error: closedStoreMessage(probe.hit), storeClosed: probe.hit, ...movementIdOf(expectedMovementId, readRestoreDet) }
  }

  const result = await transitionStatus({
    requestId:  input.request_id,
    fromStatus: 'approved',
    toStatus:   'pending',
    actorId:    user.id,
    actorRole:  'admin',
    reason:     input.reason ?? null,
    materializedMovementId: expectedMovementId,   // R1-F1, R4-B1 (see cancelRequest)
    ...(req.materialized_movement_id ? { restoreGuard: restoreGuardArgs(req, input.confirmClosedStore === true) } : {}),
    ...(req.materialized_movement_id && normalizeLicenceReason(input.licenceOverrideReason) ? { licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason) } : {}),
  })
  if (!result.ok) {
    if (result.restore?.kind === 'store_closed') return { ...storeClosedRefusal(result.restore, probe?.guardName ?? null), ...movementIdOf(expectedMovementId, readRestoreDet) }
    if (result.restore?.kind === 'licence') return { ...licenceRefusal(result.error, result.restore.info), ...movementIdOf(expectedMovementId, readRestoreDet) }
    return { ok: false, error: result.error, ...(result.restore?.kind === 'unknown' ? { outcomeUnknown: true as const, ...movementIdOf(expectedMovementId, readRestoreDet) } : {}) }
  }

  // Materialized-movement rollback: the RPC also clears materialized_movement_id on the request so the cron can re-materialize if the
  // admin re-approves later.
  // Only an admin reaches this function, so the guard was restored by gm_revert_request_bound in the same transaction as the
  // status change (the guard's row lock first, the closed-store check under it), the movement delete and the link clear (X1).
  const rolledBack = !!req.materialized_movement_id
  let finished: RevertFinish = {}
  if (rolledBack) {
    finished = await finishRevert({
      sb, req, requestId: input.request_id, kind: 'unapprove', guardName: probe?.guardName ?? null, restore: result.restore,
    })
  }

  // Notify the supervisor that their approved request is back in the queue.
  // Reuses the existing 'resubmitted' kind — semantically the closest: the
  // request is back in pending awaiting another review pass.
  void fanOutNotifications(req, 'resubmitted', { datesChanged: false }).catch(() => {})

  return { ok: true, data: { id: input.request_id, rolledBack }, ...finished }
}

/** A retry that answers a refusal (the closed-store confirm, a licence reason) must carry the movement that refusal named: without it the server would read the
 *  request's CURRENT movement and a confirmation meant for A could delete a newer B (R5-B1). */
function isConfirmationRetry(input: { confirmClosedStore?: boolean; licenceOverrideReason?: string }): boolean {
  return input.confirmClosedStore === true || !!normalizeLicenceReason(input.licenceOverrideReason)
}

/** The retry carries a movement and the request no longer links it (case-insensitive: Postgres reads a uuid either way). */
function movementChanged(carried: string | null | undefined, linked: string | null | undefined): boolean {
  return carried != null && carried.toLowerCase() !== (linked ?? '').toLowerCase()
}

/** A refusal's `movementId`: the movement the admin is being asked about, sent back on the confirm retry (R4-B1). */
function movementIdOf(id: string | null, restoreDet: string | null): { movementId?: string; restoreDetachmentId?: string } {
  return { ...(id ? { movementId: id } : {}), ...(restoreDet ? { restoreDetachmentId: restoreDet } : {}) }
}

/** The store a revert of this request restores the guard to: a transfer's home store, nothing for any other type (the database derives the same from the locked row). */
function restoreDetOf(req: RevertRequestRow): string | null {
  return req.request_type === 'transfer' ? (req.detachment_id ?? null) : null
}

/** The confirmation retry carries the store the admin was shown (none = the request restores no store) and the request now restores to another one. */
function restoreDetChanged(carried: string | null | undefined, read: string | null): boolean {
  return (carried ?? '').toLowerCase() !== (read ?? '').toLowerCase()
}

/** The expired-licence duty block refused the restore (nothing changed, the request keeps its status): the fixed sentence, plus the box's flag when the
 *  server said who may override (`info` is null for a raised EWL01, the safety net: no box). */
function licenceRefusal(error: string, info: import('@/lib/movements/licence-gate').LicenceBlockInfo | null) {
  console.error('[guard-request-revert] licence refusal, nothing changed', { code: 'licence_unprovable' })
  return { ok: false as const, error, ...(info ? { licenceBlocked: { unprovable: true, ...info } } : {}) }
}

// ── Closed-store guard helpers for cancel / undo-approval (#1778, Design 13) ─────────────────────────────

type RevertRequestRow = {
  id: string
  materialized_movement_id: string
  subject_guard_id: string
  request_type: string
  detachment_id: string | null
}

/**
 * Step 1, nothing changed: would putting the guard back (status on_duty, plus the requester's home store for a transfer) NEWLY place
 * them on a terminated store? Asks the SQL predicate in its no-lock mode (p_lock := false), so the answer is the one gm_closed_store_conflict
 * gives and TS holds no copy of the rule here (except that a permanently-out guard is skipped: nothing is restored for them). Fails OPEN on a read or probe error: the restore below re-checks under the guard's row lock.
 */
async function probeRestoreTarget(sb: any, req: RevertRequestRow): Promise<{ guardName: string | null; hit: StoreClosedInfo | null }> {
  const { data: guard, error: guardErr } = await sb
    .from('employees').select('status, detachment_id, full_name').eq('id', req.subject_guard_id).maybeSingle()
  if (guardErr || !guard) return { guardName: null, hit: null }
  const guardName: string | null = typeof guard.full_name === 'string' && guard.full_name ? guard.full_name : null
  // A permanently-out guard is never restored (the locked restore answers guard_out and writes nothing), so there is no placement to
  // confirm: skip the closed-store question rather than ask the admin to approve a restore that restores nobody (R2-F3).
  if (isPermanentOutStatus(guard.status)) return { guardName, hit: null }
  // R2-B2: a linked movement that is already dead (cancelled / withdrawn, or never applied) is only released by the locked revert: no restore, so no placement to confirm.
  // R3-B1: an unreadable movement fails OPEN like every other probe read (no question): for a live one the locked revert still answers store_closed before writing.
  const { data: mv, error: mvErr } = await sb
    .from('guard_movement_reports').select('applied_to_status, review_status').eq('id', req.materialized_movement_id).maybeSingle()
  if (mvErr || !mv || (mv.applied_to_status !== true || ['cancelled', 'withdrawn'].includes(String(mv.review_status ?? '')))) return { guardName, hit: null }
  let restoredStatus: string | null = null
  let newDet: string | null = req.request_type === 'transfer' ? (req.detachment_id ?? null) : (guard.detachment_id ?? null)
  // #3116: a transfer undone after a NEWER approved transfer keeps the guard where that one put them (the locked restore reads the same
  // answer under the guard's lock), so the question is about the guard's CURRENT store, not the old home store. An rpc error asks nothing here:
  // the locked restore's own store_closed reply asks the question if the home store really is the destination.
  if (req.request_type === 'transfer') {
    const { data: keeps, error: keepsErr } = await sb.rpc('gm_transfer_undo_keeps_store', { p_guard_id: req.subject_guard_id, p_request_id: req.id })
    if (keepsErr) {
      console.error('[guard-request-revert] keep-store probe failed, continuing to the locked restore', { guardId: req.subject_guard_id, code: keepsErr.code })
      return { guardName, hit: null }
    }
    if (keeps === true) newDet = guard.detachment_id ?? null
    else {
      // #3116 R1-B2: the same status decision the locked restore makes (same binding): a still-covering leave means the guard keeps that status and gets no Assignment Order,
      // so the prompt must not offer "Reassign to an open store". An rpc error asks nothing more here: no restoredStatus, the probe answers for on_duty as before.
      const { data: kept, error: keptErr } = await sb.rpc('gm_dayoff_restore_target', {
        p_guard_id: req.subject_guard_id, p_request_id: req.id, p_restore_det: req.detachment_id ?? null, p_restore_det_given: true,
      })
      if (keptErr) console.error('[guard-request-revert] restore-status probe failed, continuing without it', { guardId: req.subject_guard_id, code: keptErr.code })
      else if (typeof kept === 'string' && kept) restoredStatus = kept
    }
  }
  const { data, error } = await sb.rpc('gm_closed_store_conflict', {
    p_cur_status: guard.status ?? null,
    p_cur_det: guard.detachment_id ?? null,
    p_new_status: restoredStatus ?? 'on_duty',
    p_new_det: newDet,
    p_lock: false,
  })
  if (error) {
    console.error('[guard-request-revert] closed-store probe failed, continuing to the locked restore', { guardId: req.subject_guard_id, code: error.code })
    return { guardName, hit: null }
  }
  if (data === null || typeof data !== 'object') return { guardName, hit: null }
  const hit: StoreClosedInfo = {
    kind: 'revert',
    canConfirm: true,
    guardName,
    detachmentId: typeof data.detachment_id === 'string' ? data.detachment_id : null,
    detachmentName: typeof data.detachment_name === 'string' ? data.detachment_name : null,
    endDate: typeof data.end_date === 'string' ? data.end_date : null,
    ...(restoredStatus ? { restoredStatus } : {}),
  }
  return { guardName, hit }
}

/** The restore half of transitionStatus's `restoreGuard` argument: a transfer restores status AND the requester's home store, any other
 *  request the status only. */
function restoreGuardArgs(req: RevertRequestRow, confirmClosedStore: boolean) {
  const transfer = req.request_type === 'transfer'
  return {
    guardId: req.subject_guard_id,
    restoreDet: restoreDetOf(req),
    restoreDetGiven: transfer,
    unassignIfStoreClosed: confirmClosedStore,
  }
}

/** The closed-store refusal the locked restore gave (the store closed after the unlocked probe): the request did NOT change, so the
 *  admin gets the same prompt the probe would have given and may retry with the confirm. */
function storeClosedRefusal(out: Extract<RestoreOutcome, { kind: 'store_closed' }>, guardName: string | null): { ok: false; error: string; storeClosed: StoreClosedInfo } {
  const hit: StoreClosedInfo = {
    kind: 'revert', canConfirm: true, guardName,
    detachmentId: out.detachmentId, detachmentName: out.detachmentName, endDate: out.endDate,
  }
  return { ok: false, error: closedStoreMessage(hit), storeClosed: hit }
}

type RevertFinish = {
  /** A warning to toast: a person still has to act. */
  followUp?: string
  /** The server's own observation that the guard was put back WITHOUT a store (the admin's confirm was honored and the store was closed
   *  at the lock). The client keys its "Guard restored without a store" toast and the list link on this, never on its own request. */
  restoredWithoutStore?: true
  /** With `restoredWithoutStore`: the status step (a)'s own transaction wrote (the RPC's answer, #3116 R3), so "Reassign to an open store" never re-reads it after the commit. Absent = the pre-#3116 wrapper body, which always restores on_duty: revertRequestAndReassign reads it as on_duty (#3116 R5-F1); the lock-time expectedGuardStatus check still refuses any other status. */
  restoredStatus?: string
  /** With `restoredWithoutStore`: the follow-up's OTHER warnings, without the "restored without a store" sentence (which "Reassign to an open store" supersedes). */
  otherFollowUp?: string
}

/**
 * After the request's status change, the guard restore, the materialized movement's delete and the link clear committed together
 * (transitionStatus with `restoreGuard`; the RPC does all four in one transaction, X1). Returns a warning followUp when a person still
 * has to act, or nothing when all is done:
 *   - the guard is permanently out (guard_out): the request changed, the guard was left alone, the movement and the link stay as the record
 *   - the admin's confirm was honored: "<guard> was restored without a store — reassign them." (audited with store_closed_unassigned)
 */
async function finishRevert(input: {
  sb: any
  req: RevertRequestRow
  requestId: string
  kind: 'cancel' | 'unapprove'
  guardName: string | null
  restore: RestoreOutcome | undefined
}): Promise<RevertFinish> {
  const { sb, req, requestId, kind, restore } = input
  const who = input.guardName ?? 'The guard'
  const what = kind === 'cancel' ? 'The request was cancelled' : 'The request was moved back to pending'
  const notRestored = `${what}, but ${who}'s record could not be restored. Open the guard and check their status and store.`

  // A permanently-out guard (resigned, dismissed, ...) is the designed outcome, not a failure: nothing needs fixing on the guard, and
  // the movement (and, on an undo-approval, the request's link to it) is deliberately kept as the record (R3-F2).
  if (restore?.kind === 'guard_out') {
    console.warn('[guard-request-revert] guard no longer active, record left as it is', {
      request_id: requestId, guardId: req.subject_guard_id,
    })
    return { followUp: `${what}, but ${who} is no longer active, so their record was left as it is; the guard movement was kept.` }
  }

  // R2-B2: the linked movement was already dead, so the database only released it: the guard was NOT restored, never offered a store and never described as put back.
  if (restore?.kind === 'done' && restore.released) {
    return { followUp: `${what}, and ${who}'s record was left as it is: its guard movement was no longer in force (cancelled, withdrawn or never applied), so only the request's link to it was cleared.` }
  }

  if (restore?.kind !== 'done') {
    console.error('[guard-request-revert] guard left as it was after the request changed', {
      request_id: requestId, guardId: req.subject_guard_id, kind: restore?.kind ?? 'missing',
    })
    return { followUp: notRestored }
  }

  // X1: the movement delete and the link clear ran INSIDE gm_revert_request_bound, in the same transaction as the restore and the
  // request's status change. The one thing that can be left over is a movement another record still references (R1-F1: an AWOL case or an
  // arrival escalation, NO ACTION foreign keys): the RPC kept it and said so (`movementKept`). The audit row and the no-store outcome belong to the restore.
  if (restore.unassigned) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.movement.update,
      resourceType: 'guard_request',
      resourceId: requestId,
      metadata: { guard_id: req.subject_guard_id, via: kind, store_closed_unassigned: restore.unassigned },
    }).catch(() => {})
  }
  if (restore.movementKept) {
    console.error('[guard-request-revert] movement kept: another record still references it', { request_id: requestId, guardId: req.subject_guard_id, kind: 'movement_delete' })
    // The guard IS restored: name what is left over, never "could not be restored" (the wording before X1).
    const warning = `${what}, and ${who}'s record was restored, but the guard movement is still on the list and has to be deleted by hand.`
    return restore.unassigned
      ? { followUp: `${warning} ${restoredWithoutStoreFollowUp(input.guardName)}`, restoredWithoutStore: true, ...restoredStatusOf(restore), otherFollowUp: warning }
      : { followUp: warning }
  }
  if (!restore.unassigned) return {}
  return { followUp: restoredWithoutStoreFollowUp(input.guardName), restoredWithoutStore: true, ...restoredStatusOf(restore) }
}

function restoredStatusOf(restore: { restoredStatus?: string }): { restoredStatus?: string } {
  return restore.restoredStatus ? { restoredStatus: restore.restoredStatus } : {}
}
