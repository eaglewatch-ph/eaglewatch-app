// Guard Movement state-machine funnel with full side-effects.
//
// The canonical TYPE-AWARE transitions map lives in
// `lib/movements/transitions-data.ts`. This module provides
// `transitionMovement` — the single write path that enforces it with full
// side-effects for every review_status change on guard_movement_reports.
//
// Side-effects preserved from the original reviewMovement action:
//   1. NCT block on assignment_order acknowledgment.
//   2. Duplicate auto-detect during pending→acknowledged → parks the row in
//      needs_review (not acknowledged), leaving employees untouched.
//   3. employees.status + detachment_id materialization on real acknowledge.
//   4. applied_to_status bookkeeping flag.
//   5. option-(b) prior_status / prior_detachment_id snapshot on acknowledge;
//      full revert on acknowledged→cancelled.
//   6. Fire-and-forget audit log via logAuditEvent (after the commit).
//   7. All writes (movement row, employees, linked-RBTD walk-back, transition-audit row)
//      commit together through the gm_commit_transition RPC — all-or-nothing.
//   8. revalidatePath fan-out for queue, detail, and roster (opt-out via
//      `revalidate: false` for callers that router.refresh() themselves).
//
// IMPORTANT: Do NOT write directly to guard_movement_audit — that table is
// owned by the trg_guard_movement_audit trigger (migration
// 20260513000000_guard_movement_audit.sql) which captures row diffs
// automatically on every INSERT/UPDATE/DELETE.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { findDuplicateMovement, DUP_AUTOFLAG_NOTES } from '@/lib/movements/duplicate'
import { OPEN_RBTD_STATUSES, isOneOpenRbtdViolation } from '@/lib/movements/links'
import {
  SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
  autoFiledResignationRefusal,
  isAutoFiledResignation,
  isSystemFiledImportReturn,
  resignationSweepRefusal,
} from '@/lib/movements/system-filed'
import { canActOnAutoFiledResignation, getAdminAccess } from '@/lib/admin-rbac/access'
import {
  closedStoreMessage,
  parseClosedStoreReply,
  restoredWithoutStoreFollowUp,
  wouldPutGuardOnClosedStore,
  type ClosedStoreInfo,
  type StoreClosedInfo,
} from '@/lib/movements/closed-store'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { STATUS_LABELS } from '@/lib/employees'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { formatDatePHT } from '@/lib/datetime/pht'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { revalidatePath } from 'next/cache'
import {
  fireFilerMovementNotification,
  movementNotificationEventForEdge,
} from '@/lib/movements/notifications'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Re-export so existing consumers (`actions.ts`, `GuardMovementClient.tsx`)
// keep working without an import-path change. New code should import
// directly from `@/lib/movements/transitions-data`.
import {
  LICENCE_BLOCK_CODE,
  LICENCE_UNDO_REFUSED_MESSAGE,
  licenceBlockMessage,
  normalizeLicenceReason,
  parseLicenceConflict,
  type LicenceBlockInfo,
  type LicenceBlockedState,
} from '@/lib/movements/licence-gate'
export type { MovementStatus } from '@/lib/movements/transitions-data'
import type { MovementStatus } from '@/lib/movements/transitions-data'
import {
  COMMIT_REFUSED_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
  GUARD_STATUS_CHANGED_MESSAGE,
  HISTORY_CHECK_FAILED_MESSAGE,
  RECORD_ONLY_NOT_NEEDED_MESSAGE,
  RECORD_ONLY_REFUSED_MESSAGE,
  guardMovedOnMessage,
  isDefiniteDbRejection,
  isRolledBackDbError,
  leftAsIsFollowUp,
  newerMovementMessage,
  recordEditedMessage,
  REVIEW_USE_REVERT_MESSAGE,
  reviewMovementRefusal,
} from '@/lib/movements/commit-messages'
import { SAFE_CANCEL_STALE_MESSAGE } from '@/lib/movements/safe-cancel-messages'
export type MovementActorRole = 'admin' | 'supervisor' | 'cron'

// State machine guard — the canonical TYPE-AWARE map lives in
// lib/movements/transitions-data.ts (client-safe data module). Re-exported
// here so server-side consumers keep one import path.
export {
  isAllowedMovementTransition,
  movementAllowedTransitions,
  movementManualTargets,
} from '@/lib/movements/transitions-data'
import {
  isAllowedMovementTransition,
  illegalMovementTransitionMessage,
} from '@/lib/movements/transitions-data'

// ---------------------------------------------------------------------------
// statusForMovement — maps movement_type to the employees.status value written
// on acknowledgment.  Returning null means "do not flip employees.status".
//
// Canonical single source of truth. Consumers:
//   - app/dashboard/admin/deployment/guard-movement/actions.ts (imported, replaces private copy)
//   - lib/movements/submit.ts (imported, replaces private copy)
// ---------------------------------------------------------------------------

/** The employees.status a movement moves the guard TO (null = no flip).
 *  Mirrored in SQL by v_deployment_stat_events.target_status
 *  (supabase/migrations/20260904110000_deployment_stats_event_day_key.sql) and by
 *  public._movement_target_status (20261105120000_stats_import_files_returns.sql) and by
 *  the inline CASE in public.gm_dayoff_restore_target (20270129100000_undo_keeps_movement_holders.sql) —
 *  change all four. */
export function statusForMovement(movementType: string): string | null {
  if (movementType === 'request_back_to_duty') return null
  if (movementType === 'assignment_order') return 'on_duty'
  if (movementType === 'on_duty_borrowed') return 'borrowed'
  return movementType
}

/** F1a: transitions that snapshot prior_status + flip employees.status. Flag now
 *  applies like acknowledge; needs_review can be accepted (→acknowledged) or
 *  escalated (→flagged), both of which apply. */
export function isApplyingTransition(from: MovementStatus, to: MovementStatus): boolean {
  return (from === 'pending' || from === 'needs_review') && (to === 'acknowledged' || to === 'flagged' || to === 'borrowed')
}
/** acknowledged <-> flagged: the only edges gm_review_movement takes on an APPLIED row (it answers every other one with use_revert / already_applied, because its
 *  owner-run body skips the table's snapshot guard); a revert, a park, an approval or a cancel of an applied row keeps its own RPC. */
export function isLateralFlag(from: MovementStatus, to: MovementStatus): boolean {
  return (from === 'acknowledged' && to === 'flagged') || (from === 'flagged' && to === 'acknowledged')
}
/** F1b: transitions that revert the applied employees.status from the snapshot.
 *  flagged now applies on entry, so every exit that un-applies it
 *  (→pending re-review, →cancelled, →withdrawn) must revert. flagged→
 *  approved_back_to_duty is deliberately NOT here — it's the forward RBTD
 *  approve path, not an un-apply. */
export function isRevertingTransition(from: MovementStatus, to: MovementStatus): boolean {
  return (from === 'acknowledged' && (to === 'cancelled' || to === 'pending'))
    || (from === 'flagged' && (to === 'pending' || to === 'cancelled' || to === 'withdrawn'))
    // Spec A: cancelling a DEPLOYED Assignment Order reverts employees.status →
    // prior_status and detachment_id → prior_detachment_id, exactly like the
    // acknowledged-cancel path. The revert block below already keys on
    // movement_type === 'assignment_order' for the detachment revert, and the
    // AO-cancel → linked-RBTD reversal block keys on toStatus==='cancelled' +
    // movement_type==='assignment_order' — both already cover deployed AOs.
    || (from === 'deployed' && to === 'cancelled')
    || (from === 'borrowed' && to === 'cancelled')
}

/** Which leave the guard is returning from, captured onto the RBTD row at
 *  approval time so the "↩ was Sick Leave" chip and the revert have a stable
 *  anchor (F7). Prefers the RBTD form's recorded leave type; falls back to the
 *  guard's current employees.status. */
export function priorStatusForApproval(args: {
  rbtd_leave_type: string | null
  employee_status: string | null
}): string | null {
  // A blank leave type (empty, or only space / tab / CR / LF / FF / VT) is a missing one, the same set the SQL strips (btrim(.., E' \t\n\r\f\x0B', \x0B = vertical tab), #3291 R4-B4 / R5-B2 / R6-B1).
  // One negated-class test (a value is real when it holds any other character): linear, where a strip-both-ends regex backtracks quadratically on 'a' + many spaces + 'b' (#3291 R7-B2).
  return (args.rbtd_leave_type && /[^ \t\n\r\f\v]/.test(args.rbtd_leave_type) ? args.rbtd_leave_type : null) || args.employee_status || null
}

// ---------------------------------------------------------------------------
// Internal row shape used by the funnel
// ---------------------------------------------------------------------------

type MovementRow = {
  guard_id: string
  movement_type: string
  detachment_id: string | null
  effective_date: string
  applied_to_status: boolean | null
  prior_status: string | null
  prior_detachment_id: string | null
  rbtd_leave_type: string | null
  rbtd_is_discipline_case: boolean | null
  borrowed_to_detachment_id: string | null
  // Who filed it + how: tells a return the roster import recorded (never transitioned from the app).
  submitted_by: string | null
  notes: string | null
  // Ordering stamps for the "a newer movement" check (#1752 A6); a row that lacks both cannot be ordered and is never judged newer-blocked.
  reviewed_at?: string | null
  created_at?: string | null
  // R2-B2: the apply order (guard_movement_apply_seq, taken under the guard's lock); null on rows applied before the column existed.
  applied_seq?: number | string | null
}

// One select string for every funnel pre-load so the paths can't drift on
// which columns `row` carries (the discipline gate below needs
// rbtd_is_discipline_case on whichever path loaded the row).
const ROW_SELECT =
  'guard_id, movement_type, detachment_id, effective_date, applied_to_status, prior_status, prior_detachment_id, rbtd_leave_type, rbtd_is_discipline_case, borrowed_to_detachment_id, submitted_by, notes, reviewed_at, created_at, applied_seq'

// ---------------------------------------------------------------------------
// Argument + result shapes
// ---------------------------------------------------------------------------

export type MovementTransitionArgs = {
  movementId: string
  fromStatus: MovementStatus
  toStatus: MovementStatus
  actorId: string | null
  actorRole: MovementActorRole
  reason?: string | null
  /** When advancing an RBTD approved_back_to_duty → back_to_duty, the
   *  assignment_order id that closed it. Written to resulting_movement_id. */
  resultingMovementId?: string | null
  /**
   * Run the revalidatePath fan-out below. Defaults to true. The Guard Movement
   * queue actions (acknowledge / flag / cancel / resubmit / confirm-borrowed /
   * approve-back-to-duty / withdraw / bulk) pass false: every caller
   * router.refresh()es on success, and a revalidatePath in an action makes the
   * response carry a SECOND full render of the route (root layout + sidebar
   * badges + page) — see CLAUDE.md, revalidatePath() trap. Paths whose callers
   * do not refresh keep the default. submit.ts forwards its own `revalidate`
   * option here, and createAOLikeMovement passes false (QuickFileModal repaints).
   */
  revalidate?: boolean
  /**
   * The admin's answer to the closed-store confirm (#1778): "put the guard back WITHOUT a store". Honored only on a REVERTING
   * transition by an admin actor; the funnel then sends `unassign_if_store_closed` in the employee patch. Never forwarded for an
   * apply, for a non-admin, or from a batch, whatever the caller passes.
   */
  confirmClosedStore?: boolean
  /**
   * The guard's state the caller's page read, sent as `expected_status` / `expected_detachment_id` on a REVERTING plan (today only an
   * APPLY sends them). Only the one-click safe cancel passes it, together with `commitRpc: 'gm_cancel_loan_safely'`; absent, the plan
   * is byte-identical to before.
   */
  expectedEmployee?: { status: string | null; detachmentId: string | null }
  /**
   * The guard's status the caller decided on, for a transition that has NO employee patch of its own (today only the queue's "close request,
   * guard already on duty" cancel). Sent as `{ id, expected_status, check_only: true }`: gm_commit_transition locks the guard and compares the
   * status under the lock (a mismatch is the usual `guard_status` conflict, nothing written) but writes nothing to the guard. Ignored when
   * the transition has an employee patch (that patch carries its own checks).
   */
  guardCheck?: { guardId: string; status: string }
  /** The RPC that commits the plan. Default: `gm_review_movement` for a forward / unapplied edge, `gm_revert_movement` for a reverting one (#2900 PR 3: the session never
   *  calls the movement core). `gm_cancel_loan_safely` adds the safe-cancel rule checked under the guard's locks (a reply `not_safe` then means the rule no longer holds: nothing was written). */
  commitRpc?: CommitRpcName
  /**
   * The Deployment editor's reason for completing an APPLY or a REVERSAL of an expired / no-date person (plan 2026-11-17-licence-duty-block,
   * O5 / O8). Sent inside the employee patch as `licence_override_reason` (the allowlisted place, beside `unassign_if_store_closed`); the
   * database decides whether it counts (licence_override_actor_ok), a reason from anyone else changes nothing. Blank = not sent.
   */
  licenceOverrideReason?: string
  /**
   * The admin's answer to the "guard has moved on" stop (#1752): cancel / withdraw the RECORD ONLY and leave the guard as they are.
   * `status` + `detachmentId` are the state the dialog SHOWED; the commit compares the guard with exactly that under the guard's row
   * lock and writes no status / store change. Honoured only for an admin actor, a single (non-batch) REVERT plan and a target of
   * cancelled / withdrawn; any other use is refused before an rpc. Both keys are required at runtime.
   */
  cancelRecordOnly?: { status: string; detachmentId: string | null }
  /** True when the caller is a batch loop: a moved-on guard is then only reported, never offered "cancel the record only". */
  fromBatch?: true
}

export type CommitRpcName = 'gm_cancel_loan_safely' | 'gm_review_movement' | 'gm_revert_movement'

export type MovementTransitionResult =
  | {
      ok: true
      movementId: string
      appliedToStatus: boolean
      flaggedAsDuplicate: boolean
      revertedToPriorState: boolean
      /**
       * Set when the status change committed but a required side effect was
       * knowingly left undone (a reverting transition of an applied row whose
       * prior state was never recorded, or an AO cancel whose linked
       * back-to-duty request could not be reversed). The row IS in its new
       * status; a person must finish the job. Optional — single-row callers
       * can ignore it; the bulk path surfaces it.
       */
      followUp?: string
      /** Set only when the SERVER observed the guard left WITHOUT a store: the admin's confirm was honored at the lock, or an exit undo
       *  restored a status with no store to name. The client words its "restored without a store" toast and the anomalies link on this,
       *  never on the fact that it sent `confirmClosedStore`. */
      restoredWithoutStore?: true
      /** With `restoredWithoutStore`: the status the revert restored (the movement's prior status), so "Reassign to an open store" can refuse a status an Assignment Order cannot take (R1-F3). */
      restoredStatus?: string
      /** With `restoredWithoutStore`: the follow-up's OTHER warnings, without the "restored without a store" sentence (which "Reassign to an open store" supersedes). */
      otherFollowUp?: string
      /** The record changed but the GUARD WAS NOT MOVED (#1752): they were already where the revert would put them, or the admin chose
       *  "cancel the record only". A TERMINAL result: `revertedToPriorState` is false only because nothing was restored, never because a prior
       *  state was missing, so no "prior status was not on file" warning, no revert-and-reassign. `followUp` carries the fixed sentence. */
      leftAsIs?: { status: string; reason: 'already_there' | 'record_only' }
    }
  | {
      ok: false
      error: string
      /** Set when the commit's own reply cannot prove the database rejected it
       *  (lost network reply, gateway 5xx, a 4xx with no database error code):
       *  the transition MAY have committed. */
      outcomeUnknown?: true
      /** Set when the closed-store guard refused (nothing was changed): the resulting store is terminated. `canConfirm` is true for
       *  an admin on a revert (the UI offers "restore without a store" and re-calls with `confirmClosedStore: true`); `error` is the
       *  ready-made message (it names the guard, so it is for the user only, never for a log). */
      storeClosed?: StoreClosedInfo
      /** Set when the expired-licence duty block refused (nothing was changed). `unprovable` = a reversal the provenance ledger cannot prove
       *  (O8); false = a posting that needs an override. `canOverride` (a Deployment editor, decided in SQL) is what lets the UI offer the
       *  reason box and re-call with `licenceOverrideReason`; absent/false = the fixed sentence only. `error` is the ready sentence. */
      licenceBlocked?: { unprovable: boolean; state: LicenceBlockedState; date: string | null; canOverride: boolean }
      /** Set when a revert was stopped because the guard is not where this movement put them (#1752); nothing was changed. `error` is the
       *  ready-made message (it names the guard: for the user only, never a log). An admin may confirm "cancel the record only" when
       *  `canCancelRecordOnly`, re-calling with `cancelRecordOnly: { status: currentStatus, detachmentId: currentDetachmentId }`. */
      guardMovedOn?: GuardMovedOnInfo
    }

export type GuardMovedOnInfo = {
  guardName: string | null
  currentStatus: string
  currentDetachmentId: string | null
  currentDetachmentName: string | null
  /** The status the revert would have restored. */
  restoreStatus: string
  canCancelRecordOnly: boolean
  /** The transition the admin asked for (cancelled / withdrawn / pending): the dialog and the sentences word the action accordingly (R1-B11). */
  toStatus: string
  /** `moved_on`: the guard is in a third state; `record_edited`: the movement was edited after it was applied (A1); `newer_movement`: a newer live
   *  movement of the same guard has changed them since (A6). */
  reason: 'moved_on' | 'record_edited' | 'newer_movement'
}

/** The columns a transition may write on guard_movement_reports: exactly the keys `transitionMovement` puts in its `update`
 *  object (and in the linked walk-back's). Mirrored by SQL gm_updatable_columns() (20261012100000_gm_commit_transition.sql):
 *  a vitest pins every transition branch to this list and a SQL arm pins this list to the function. Change all three together. */
export const GM_UPDATABLE_COLUMNS = [
  'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status', 'duplicate_of', 'reviewer_notes',
  'prior_status', 'prior_detachment_id', 'cancelled_at', 'cancelled_by', 'cancel_reason',
  'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id',
] as const

/** Fixed message for `outcomeUnknown` failures (the raw error can be gateway HTML). */
export const OUTCOME_UNKNOWN_MESSAGE = 'Outcome unknown — open the movement to check'

/** Fixed message when the guard's current record cannot be read before an applying transition (nothing was changed). */
export const PRIOR_STATE_READ_FAILED = "Could not read the guard's current record — nothing was changed. Try again."
/** The movement row itself could not be read before transitioning (fail closed, nothing written). Never carries the database's text. */
export const MOVEMENT_READ_FAILED = 'Could not load the movement — nothing was changed. Try again.'
/** The has_blocking_tag check failed, so an Assignment Order cannot be issued yet (fail closed, nothing written). */
export const BLOCKING_TAG_CHECK_FAILED = 'Could not check the guard\'s non-conforming tags — nothing was changed. Try again.'

/** An applying transition (an acknowledge, flag, resubmit or confirm of a pending movement) found the guard's status or detachment
 *  changed since the reviewer's page read it (owner-confirmed 2026-11-06). The wording differs from GUARD_STATUS_CHANGED_MESSAGE
 *  ("while you were filing") on purpose: this funnel reviews, it does not file. Nothing was changed. */
export const GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE =
  "The guard's status changed while you were reviewing this movement — nothing was changed. Reload and review it again."
// Defined in commit-messages.ts (client-safe: this module imports server-only code); re-exported so existing importers keep working.
export {
  COMMIT_REFUSED_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
  GUARD_STATUS_CHANGED_MESSAGE,
  isDefiniteDbRejection,
  isRolledBackDbError,
}

export const FOLLOW_UP_PRIOR_STATE_MISSING =
  "Prior state not recorded — reconcile the guard's record manually"
export const ONE_OPEN_RBTD_REOPEN_MESSAGE = 'This guard already has an open back-to-duty request. Close it before reopening this one.'
export const FOLLOW_UP_RBTD_NOT_REVERSED =
  'Linked back-to-duty request was not reversed — open it to reconcile'

// ---------------------------------------------------------------------------
// transitionMovement — the full funnel
// ---------------------------------------------------------------------------

export async function transitionMovement(
  args: MovementTransitionArgs,
): Promise<MovementTransitionResult> {
  const supabase = await createClient()
  const now = new Date().toISOString()

  // ── Load the row FIRST — one ROW_SELECT for every path ───────────────────
  // The state-machine gate below is movement-type-aware, so the type must be
  // known before any decision. FAIL CLOSED on a fetch error: proceeding
  // type-blind would let (e.g.) an RBTD slip into acknowledged — the exact
  // fail-open bug Batch A's finding 4 fixed for one path; this generalizes it
  // to all of them. This also collapses the four old conditional pre-load
  // blocks (and the late acknowledged-path load) into one query.
  const { data: rowData, error: rowErr } = await (supabase as any)
    .from('guard_movement_reports')
    .select(ROW_SELECT)
    .eq('id', args.movementId)
    .maybeSingle()
  if (rowErr) {
    // Never the database's text (h34): fixed copy to the caller, the code to the log (h14).
    console.error('[movement-transition] movement read failed', { movementId: args.movementId, code: rowErr.code })
    return { ok: false, error: MOVEMENT_READ_FAILED }
  }
  const row: MovementRow | null = rowData ?? null
  if (!row) return { ok: false, error: 'Movement not found' }

  // ── A return the roster import filed is bookkeeping ───────────────────────
  // The import already moved the guard (status + detachment); cancelling, undoing,
  // withdrawing, flagging or re-applying this row would revert or re-apply that move from a
  // historical snapshot. The database trigger on guard_movement_reports is the hard line for
  // every session role; this is the friendly first line, ahead of the state-machine gate so
  // the answer is the same whatever the row's current status.
  if (isSystemFiledImportReturn(row)) {
    return { ok: false, error: SYSTEM_FILED_IMPORT_RETURN_REFUSAL }
  }

  // ── A Resignation the nightly run filed (#2607) ───────────────────────────
  // Only Discipline / Deployment staff (and super admins / department managers) may acknowledge or cancel it, and nothing else
  // exists for it (no Flag, no Undo, no Withdraw). The row guard on guard_movement_reports is the hard line; this answers before
  // the state-machine gate and before any write, whatever the row's status.
  if (isAutoFiledResignation(row)) {
    const refusal = autoFiledResignationRefusal(args.fromStatus, args.toStatus, canActOnAutoFiledResignation(await getAdminAccess()))
    if (refusal) return { ok: false, error: refusal }
  }

  // ── THE single type-aware state-machine gate ──────────────────────────────
  // Every caller (queue pill, ⋯ menu, keyboard, bulk, widget, detail page,
  // submit.ts auto-advance, AO-cancel reversal) flows through this one check,
  // so no path can bypass a per-type rule. Replaces the old type-blind guard
  // PLUS the ad-hoc RBTD-never-acknowledged and borrowed-only gates.
  if (!isAllowedMovementTransition(row.movement_type, args.fromStatus, args.toStatus)) {
    return {
      ok: false,
      error: illegalMovementTransitionMessage(row.movement_type, args.fromStatus, args.toStatus),
    }
  }

  // Pre-write side-effects that are specific to the pending→acknowledged path
  let dupOf: string | null = null

  // ── pending → applying edge: NCT block (acknowledge only) + duplicate detection (every applying edge) ──
  if (args.fromStatus === 'pending' && isApplyingTransition('pending', args.toStatus)) {
    // Block acknowledging an assignment_order when the guard has unresolved
    // blocking non-conforming tag(s).
    if (args.toStatus === 'acknowledged' && row.movement_type === 'assignment_order') {
      // Service-role client: has_blocking_tag is SECURITY DEFINER, gates only on
      // is_active_user() and no longer carries the `authenticated` grant. Both
      // paths into this branch (acknowledgeMovement, bulkTransitionMovements)
      // gate on requireAdminSectionEdit('deployment') first.
      const { data: blockData, error: blockErr } = await (createAdminClient() as any).rpc(
        'has_blocking_tag',
        { p_employee_id: row.guard_id },
      )
      if (blockErr) {
        console.error('[movement-transition] blocking-tag check failed', {
          movementId: args.movementId,
          guardId: row.guard_id,
          code: blockErr.code,
        })
        return { ok: false, error: BLOCKING_TAG_CHECK_FAILED }
      }
      if (blockData === true) {
        return {
          ok: false,
          error:
            'Cannot issue Assignment Order: this guard has unresolved blocking non-conforming tag(s). Resolve the tag first.',
        }
      }
    }

    // Duplicate check: an OLDER non-duplicate row with the same tuple (by created_at, id: the order
    // gm_review_movement parks by, which refuses any other twin) may exist. If found, park this row
    // instead of applying it. A row with no created_at cannot be ordered: never parked.
    const found = row.created_at
      ? await findDuplicateMovement(
          supabase as any,
          row.guard_id,
          row.movement_type,
          row.effective_date,
          row.detachment_id,
          { createdAt: row.created_at, id: args.movementId },
        )
      : null
    if (found !== null && found !== args.movementId) dupOf = found
  }

  // ── Discipline-case RBTD approval requires a written note ────────────────
  // The widget already enforces this client-side, but the ⋯ menu, the inline
  // pill, and the keyboard shortcut all reach this funnel too — enforce it
  // centrally so no path can approve a discipline case without an audit note.
  // The back_to_duty → approved_back_to_duty AO-cancel reversal is exempt
  // (it's an automatic walk-back, not an approval decision) — the gate keys
  // on fromStatus pending|flagged via the pre-load condition above.
  if (
    (args.fromStatus === 'pending' || args.fromStatus === 'flagged') &&
    args.toStatus === 'approved_back_to_duty' &&
    row.movement_type === 'request_back_to_duty' &&
    row.rbtd_is_discipline_case === true &&
    !args.reason?.trim()
  ) {
    return {
      ok: false,
      error: 'This Request Back to Duty is a discipline case — a written note is required to approve it.',
    }
  }

  // ── Build the update payload ───────────────────────────────────────────────
  //
  // We build the FULL update — including applied_to_status, prior_status, and
  // prior_detachment_id — plus the employees patch and the linked-RBTD walk-back,
  // and hand all of it to gm_commit_transition below: ONE transaction, so a
  // failure anywhere (a concurrent update, the employees write) leaves nothing
  // half-applied.
  const update: Record<string, unknown> = {}

  if (dupOf) {
    // Auto-needs-review path: when a duplicate is detected during a
    // pending→acknowledged call, we park the row in 'needs_review' instead
    // of 'acknowledged'. This is the only place a write deviates from
    // args.toStatus — the optimistic lock still locks on
    // args.fromStatus ('pending') and that is correct: the ROW is still
    // pending at this moment. The canonical transitions map is not
    // violated because the auto-write is system-initiated (duplicate
    // detector), not actor-initiated. See deviation doc §3.2 / §2 item (b).
    update.review_status     = 'needs_review'
    update.reviewer_id       = args.actorId
    update.reviewed_at       = now
    update.applied_to_status = false
    update.duplicate_of      = dupOf
    update.reviewer_notes    = DUP_AUTOFLAG_NOTES
  } else {
    update.review_status = args.toStatus

    // Re-stamp the reviewer on every entry into an "applied" review state. For
    // the lateral acknowledged ↔ flagged moves this just updates who/when last
    // touched it; the apply/revert blocks below both no-op for that edge, so
    // applied_to_status + the prior_* snapshot survive untouched.
    if (args.toStatus === 'acknowledged' || args.toStatus === 'flagged') {
      update.reviewer_id = args.actorId
      update.reviewed_at = now
    }

    // Flag reason → reviewer_notes. Keyed on toStatus (not on apply/revert), so
    // the acknowledged → flagged lateral still records its reason here.
    if (args.toStatus === 'flagged' && args.reason) {
      update.reviewer_notes = args.reason
    }

    // acknowledged→pending OR flagged→pending: undo the prior review. Wipe
    // reviewer_id/reviewed_at/applied_to_status + the prior_status snapshot so the
    // row re-enters the queue clean. reviewer_notes is preserved (history).
    if (args.toStatus === 'pending' && (args.fromStatus === 'acknowledged' || args.fromStatus === 'flagged')) {
      update.reviewer_id         = null
      update.reviewed_at         = null
      update.applied_to_status   = false
      update.prior_status        = null
      update.prior_detachment_id = null
    }

    if (args.toStatus === 'cancelled') {
      update.cancelled_at  = now
      update.cancelled_by  = args.actorId
      update.cancel_reason = args.reason ?? null
    }

    if (args.toStatus === 'withdrawn') {
      update.withdrawn_at     = now
      update.withdrawn_by     = args.actorId
      update.withdrawn_reason = args.reason ?? null
    }

    // ── RBTD approval (pending|flagged → approved_back_to_duty) ──────────────
    // Admin approves the return. Snapshot which leave the guard is coming back
    // from (prior_status, F7) so the "↩ was Sick Leave" chip + the undo have a
    // stable anchor. Do NOT flip employees.status — the guard stays out until
    // an Assignment Order advances this to back_to_duty (Task 5).
    if (args.toStatus === 'approved_back_to_duty') {
      update.reviewer_id = args.actorId
      update.reviewed_at = now
      if (args.reason) update.reviewer_notes = args.reason
      const { data: emp } = await (supabase as any)
        .from('employees').select('status').eq('id', row.guard_id).maybeSingle()
      update.prior_status = priorStatusForApproval({
        rbtd_leave_type: row.rbtd_leave_type ?? null,
        employee_status: emp?.status ?? null,
      })
      // Do NOT flip employees.status — RBTD approval keeps the guard out.
    }

    // ── Undo RBTD approval (approved_back_to_duty → pending) ─────────────────
    // Wipe the approval artifacts so the row is genuinely back in the review
    // queue. No employees revert — approval never flipped employees.status.
    if (args.fromStatus === 'approved_back_to_duty' && args.toStatus === 'pending') {
      update.reviewer_id  = null
      update.reviewed_at  = null
      update.prior_status = null
    }

    // ── AO auto-advance (approved_back_to_duty → back_to_duty) ───────────────
    // The Assignment Order (Task 5) closes the RBTD: link it via
    // resulting_movement_id. employees.status was already set to on_duty by the
    // assignment_order insert — do NOT touch employees here.
    if (args.toStatus === 'back_to_duty') {
      update.resulting_movement_id = args.resultingMovementId ?? null
    }

    // ── AO-cancel reversal (back_to_duty → approved_back_to_duty) ────────────
    // Clear the link to the cancelled AO. employees.status revert is handled by
    // the AO's own acknowledged→cancelled revert block — do NOT revert here
    // (would double-revert).
    if (args.fromStatus === 'back_to_duty' && args.toStatus === 'approved_back_to_duty') {
      update.resulting_movement_id = null
    }

    // ── Real acknowledge (not dup-flagged): snapshot employees state ─────────
    // We SELECT the guard's current state and write the snapshot into the
    // movement row's update payload. No employees mutation here — the planned
    // flip (planEmployeePatch) rides the same gm_commit_transition call as the
    // movement update, so the snapshot and the flip commit or roll back together.
    if (isApplyingTransition(args.fromStatus, args.toStatus)) {
      const nextStatus = statusForMovement(row.movement_type)
      if (nextStatus) {
        const { data: priorEmp, error: priorErr, status: priorStatus } = await (supabase as any)
          .from('employees')
          .select('status, detachment_id')
          .eq('id', row.guard_id)
          .maybeSingle()
        // FAIL CLOSED before any write: a failed read (status 0 = the network dropped) used to store prior_status = null,
        // and a later revert of this acknowledgment then raised a false "prior state not recorded" follow-up and left
        // the guard's record unreverted. Nothing is committed yet, so this is a plain, retryable error.
        if (priorErr) {
          console.error('[movement-transition] guard record read failed before apply', {
            movementId: args.movementId,
            guardId: row.guard_id,
            status: priorStatus,
            code: priorErr.code,
            error: priorErr,
          })
          return { ok: false, error: PRIOR_STATE_READ_FAILED }
        }
        update.prior_status        = priorEmp?.status ?? null
        update.prior_detachment_id = priorEmp?.detachment_id ?? null
        update.applied_to_status   = true
      }
    }
  }

  // ── Employee patch (apply / revert), planned now and committed with the row ─
  const empPlan = planEmployeePatch({
    fromStatus: args.fromStatus,
    toStatus: args.toStatus,
    dupOf,
    row,
    appliedToStatus: update.applied_to_status === true,
  })
  const followUps: string[] = []
  if (empPlan.followUp) followUps.push(empPlan.followUp)

  // R2-B1: cancelling an APPLIED approved request has no revert patch, so the commit would close it with the guard still in the applied state
  // (the table's snapshot guard sees no change). It is undone through the revert entry point, as gm_review_movement answers (use_revert).
  if (row.applied_to_status === true && args.fromStatus === 'approved_back_to_duty' && args.toStatus === 'cancelled') {
    console.error('[movement-transition] cancel of an applied approved request refused, nothing committed', { movementId: args.movementId, code: 'use_revert' })
    return { ok: false, error: REVIEW_USE_REVERT_MESSAGE }
  }

  // ── Closed-store pre-check for a non-admin (#1778 Design 8) ────────────────
  // Only an admin can write the guard's record (employees UPDATE is admin-tier), so a supervisor's revert would die at the RPC's row
  // lock with a generic "could not update". Give them the real reason first, and no confirm. SQL stays the enforcement for admins.
  if (empPlan.kind === 'revert' && empPlan.patch && args.actorRole !== 'admin') {
    const hit = await closedStorePreCheck(supabase as any, row.guard_id, typeof empPlan.patch.status === 'string'
      ? { ...empPlan.patch, status: await effectiveRestoreStatus(supabase as any, row.guard_id, args.movementId, empPlan.patch.status) }   // #3291 R3-B5: the status SQL would write
      : empPlan.patch)
    if (hit) {
      console.error('[movement-transition] closed-store refusal, nothing committed', { movementId: args.movementId, code: 'store_closed' })
      return closedStoreFailure({ info: hit, kind: 'revert', canConfirm: false, guardName: await readGuardName(supabase as any, row.guard_id) })
    }
  }

  // ── #1752: a revert checks the guard first ────────────────────────────────
  // A REVERT of an applied movement puts the guard back ONLY if they are still where THIS movement put them: the plan below sends the
  // applied state as `expected_status` / `expected_detachment_id` and the database compares it under the guard's row lock. Before that, an
  // admin's revert reads the movement's history (edited after it applied? A1) and its guard's newer movements (A6): neither may drive a
  // real revert. The loan safe cancel (`expectedEmployee` / `gm_cancel_loan_safely`) keeps its own conflict handling untouched (A7).
  const commitRpc: CommitRpcName | undefined = args.commitRpc
  const isAdmin = args.actorRole === 'admin'
  const revertPatch = empPlan.kind === 'revert' ? empPlan.patch : null
  const appliedState = revertPatch ? appliedStateOf(row) : null
  const restoreState = revertPatch ? restoreStateOf(revertPatch) : null
  const guardedRevert = appliedState !== null && restoreState !== null && !args.expectedEmployee && !commitRpc
  const canRecordOnly = guardedRevert && isAdmin && args.fromBatch !== true && (args.toStatus === 'cancelled' || args.toStatus === 'withdrawn')
  let recordOnly: RecordOnlyPlan | null = null

  if (args.cancelRecordOnly !== undefined) {
    // Bound to what the dialog showed (A5): both keys, at runtime, from an admin, on a single cancel / withdraw. Anything else is refused,
    // including a confirm whose revert plan no longer exists (a stale dialog: the report went back to pending meanwhile; R1-B7).
    const shown = args.cancelRecordOnly as Partial<{ status: unknown; detachmentId: unknown }> | null
    const wellFormed = !!shown && typeof shown.status === 'string' && shown.status.length > 0
      && (shown.detachmentId === null || typeof shown.detachmentId === 'string')
    if (!canRecordOnly || !wellFormed) {
      console.error('[movement-transition] record-only request refused, nothing committed', { movementId: args.movementId, code: 'record_only_refused' })
      return { ok: false, error: RECORD_ONLY_REFUSED_MESSAGE }
    }
  }

  if (revertPatch && !appliedState && isAdmin && !args.expectedEmployee && !commitRpc) {
    // R1-B4: an applied row whose CURRENT type cannot say what it applied (retyped as a Request Back to Duty) must never drive a revert: the
    // history check below would be skipped and its old prior_status written over whatever the guard is now. Nothing is written.
    const g = await readGuardNow(supabase as any, row.guard_id)
    if (!g.ok) return { ok: false, error: PRIOR_STATE_READ_FAILED }
    console.error('[movement-transition] revert stopped, nothing committed', { movementId: args.movementId, code: 'record_edited' })
    return guardMovedOnFailure(supabase as any, {
      movementId: args.movementId, guardId: row.guard_id, here: { status: g.status, detachmentId: g.detachmentId }, restoreStatus: restoreStateOf(revertPatch).status,
      reason: 'record_edited', canCancelRecordOnly: false, toStatus: args.toStatus, guardName: g.name,
    })
  }

  if (guardedRevert && appliedState && restoreState) {
    if (isAdmin) {
      const stop = await revertStopCheck(supabase as any, args.movementId, row)
      if (stop === 'unknown') {
        console.error('[movement-transition] history check failed, nothing committed', { movementId: args.movementId, code: 'history_unknown' })
        return { ok: false, error: HISTORY_CHECK_FAILED_MESSAGE }
      }
      if (args.cancelRecordOnly) {
        // A normal cancel is right when the guard is still where this movement put them (a trusted record, nothing newer).
        if (!stop && sameGuardState(appliedState, args.cancelRecordOnly)) {
          console.error('[movement-transition] record-only not needed, nothing committed', { movementId: args.movementId, code: 'record_only_not_needed' })
          return { ok: false, error: RECORD_ONLY_NOT_NEEDED_MESSAGE }
        }
        recordOnly = { state: { status: args.cancelRecordOnly.status, detachmentId: args.cancelRecordOnly.detachmentId }, reason: 'record_only' }
      } else if (stop) {
        const g = await readGuardNow(supabase as any, row.guard_id)
        if (!g.ok) return { ok: false, error: PRIOR_STATE_READ_FAILED }
        // A newer movement does not stop the "already there" shortcut: it restores nothing (A6).
        if (stop.reason === 'newer_movement' && sameGuardState(restoreState, { status: g.status, detachmentId: g.detachmentId })) {
          recordOnly = { state: { status: g.status ?? '', detachmentId: g.detachmentId }, reason: 'already_there' }
        } else {
          console.error('[movement-transition] revert stopped, nothing committed', { movementId: args.movementId, code: stop.reason })
          return guardMovedOnFailure(supabase as any, {
            movementId: args.movementId, guardId: row.guard_id, here: { status: g.status, detachmentId: g.detachmentId }, restoreStatus: restoreState.status,
            reason: stop.reason, canCancelRecordOnly: canRecordOnly, toStatus: args.toStatus, newer: stop.newer, guardName: g.name,
          })
        }
      }
    } else {
      // A4: a supervisor's revert dies at the guard's row lock (the guard row is admin-tier writable) before any state comes back. When the
      // guard is READABLE and not in the applied state, say so; unreadable = today's path (no details disclosed). Nothing is written either way.
      const g = await readGuardNow(supabase as any, row.guard_id)
      if (g.ok && g.status !== null && !sameGuardState(appliedState, { status: g.status, detachmentId: g.detachmentId })) {
        console.error('[movement-transition] revert stopped, nothing committed', { movementId: args.movementId, code: 'moved_on' })
        return guardMovedOnFailure(supabase as any, {
          movementId: args.movementId, guardId: row.guard_id, here: { status: g.status, detachmentId: g.detachmentId }, restoreStatus: restoreState.status,
          reason: 'moved_on', canCancelRecordOnly: false, toStatus: args.toStatus, guardName: g.name,
        })
      }
    }
  }
  const prepareRecordOnly = async (rec: RecordOnlyPlan): Promise<PreparedRecordOnly> => {
    const storeName = await readStoreName(supabase as any, rec.state.detachmentId)
    const note = `Record only: the guard was not moved (was ${statusLabelOf(rec.state.status)} at ${storeName ?? 'no store'}).`
    return { ...rec, storeName, reasonText: args.reason?.trim() ? `${args.reason.trim()} ${note}` : note }
  }
  let recordOnlySent: PreparedRecordOnly | null = recordOnly ? await prepareRecordOnly(recordOnly) : null

  // ── AO cancellation → the RBTD it closed gets walked back IN THE SAME COMMIT ─
  // (back_to_duty → approved_back_to_duty). The lookup happens BEFORE the commit
  // so the whole thing is one all-or-nothing RPC; employees.status is reverted by
  // the AO's own revert patch above, the walk-back only clears resulting_movement_id.
  let linked: LinkedReversal | null = null
  // The preflight only PREDICTS the walk-back (gm_revert_movement derives and performs it itself, under lock): `linkedId` is the request the
  // lookup found even when the preflight declined to build `linked`, `preflightWarns` is its "not reversed" guess. The committed
  // outcome.linked decides which of the two is reported.
  let linkedId: string | null = null
  let preflightWarns = false
  if (args.toStatus === 'cancelled' && row.movement_type === 'assignment_order' && !recordOnlySent) {
    const { data: linkedRbtd, error: linkedErr } = await (supabase as any)
      .from('guard_movement_reports')
      .select('id, guard_id, movement_type, rbtd_leave_type')
      .eq('resulting_movement_id', args.movementId)
      .eq('review_status', 'back_to_duty')
      .maybeSingle()
    if (linkedErr) {
      // Cannot tell whether a linked RBTD exists — never assume "none".
      console.error('[rbtd] AO cancelled but the linked RBTD lookup failed — manual reconciliation needed.', {
        movementId: args.movementId,
        error: linkedErr,
      })
      preflightWarns = true
    } else if (linkedRbtd?.id) {
      linkedId = linkedRbtd.id
      if (await anotherOpenRbtd(supabase, linkedRbtd.guard_id, linkedRbtd.id)) {
        // Spec §9.5: the guard already has ANOTHER open back-to-duty request (or the look failed: never assume none). The cancel still
        // succeeds; the closed request is not reopened, because the database allows one open request per guard.
        console.error('[rbtd] AO cancelled; the guard has another open RBTD (or the check failed), the linked RBTD was not walked back.', { rbtdId: linkedRbtd.id })
        preflightWarns = true
      } else if (!isAllowedMovementTransition(linkedRbtd.movement_type, 'back_to_duty', 'approved_back_to_duty')) {
        console.error('[rbtd] AO cancelled but the linked RBTD cannot be walked back — manual reconciliation needed.', {
          rbtdId: linkedRbtd.id,
        })
        preflightWarns = true
      } else {
        // The walk-back's prior_status fallback is the guard's status AFTER the AO's revert: the planned patch when
        // there is one for the same guard, else the guard's current record.
        let employeeStatusAfter: string | null = null
        if (empPlan.patch && linkedRbtd.guard_id === row.guard_id && typeof empPlan.patch.status === 'string') {
          employeeStatusAfter = empPlan.patch.status
        } else {
          const { data: linkedEmp } = await (supabase as any)
            .from('employees').select('status').eq('id', linkedRbtd.guard_id).maybeSingle()
          employeeStatusAfter = linkedEmp?.status ?? null
        }
        linked = buildLinkedReversal({
          linkedId: linkedRbtd.id,
          rbtdLeaveType: linkedRbtd.rbtd_leave_type ?? null,
          employeeStatusAfter,
          actorId: args.actorId,
          actorRole: args.actorRole,
          now,
        })
      }
    }
  }

  // ── ONE all-or-nothing commit ──────────────────────────────────────────────
  // gm_commit_transition (SECURITY INVOKER, so the same RLS as the old multi-step
  // writes applies) does the guarded UPDATE, the employees patch, the linked
  // walk-back and the transition-audit row in a single transaction. A failure
  // anywhere rolls the lot back: the row never moves without its side effects.
  const commitEmployee: CommitEmployee | null = !empPlan.patch && args.guardCheck
    ? { id: args.guardCheck.guardId, expected_status: args.guardCheck.status, check_only: true }
    : empPlan.patch
      ? {
          id: row.guard_id,
          ...empPlan.patch,
          // The admin's closed-store confirm: a REVERT plan only, an ADMIN actor only, and only when the caller sent the answer.
          ...(empPlan.kind === 'revert' && args.confirmClosedStore === true && args.actorRole === 'admin'
            ? { unassign_if_store_closed: true as const }
            : {}),
          // A Deployment editor's licence override reason (apply or revert); the database alone decides whether it counts.
          ...(normalizeLicenceReason(args.licenceOverrideReason) ? { licence_override_reason: normalizeLicenceReason(args.licenceOverrideReason) } : {}),
          // A REVERT sends them only when the caller named the state its page read (the safe cancel); otherwise neither key.
          ...(empPlan.kind === 'revert' && args.expectedEmployee
            ? { expected_status: args.expectedEmployee.status, expected_detachment_id: args.expectedEmployee.detachmentId }
            : {}),
          // APPLY only: the RPC compares the guard (under its row lock) with the very state this call stored as the prior, so a
          // guard that moved since the unlocked read above is a `guard_conflict`, not a stale prior. A revert sends neither key (unless expectedEmployee).
          ...(empPlan.kind === 'apply'
            ? {
                expected_status: (update.prior_status as string | null | undefined) ?? null,
                expected_detachment_id: (update.prior_detachment_id as string | null | undefined) ?? null,
              }
            : {}),
          // #1752: a guarded REVERT names the state THIS movement put the guard in; the database refuses (conflict, nothing written) when
          // they are no longer there. Status only for a type whose apply never moved the store.
          ...(guardedRevert && appliedState
            ? {
                expected_status: appliedState.status,
                ...(appliedState.detachmentId !== undefined ? { expected_detachment_id: appliedState.detachmentId } : {}),
              }
            : {}),
        }
      : null
  // #2900 PR 2 / 3: the session never calls the movement core. Every NON-reverting edge (an unapplied row, the lateral flag, an apply, the park, the compare-only check, the back-to-duty close with its
  // order link) goes through gm_review_movement, which takes only the page's facts and derives the update, the audit row, the employee patch and the actor itself. Every REVERTING edge of an
  // applied row (cancel / withdraw / undo, the record-only answer, the closed request's walk-back, the AO-cancel walk-back) goes through gm_revert_movement, which derives the same way. The plan built
  // above stays the UX pre-check (what the page shows); it is not what is sent. Only the loan safe cancel keeps its own DEFINER RPC.
  const revertEdge = (row.applied_to_status === true && !isLateralFlag(args.fromStatus, args.toStatus) && !isApplyingTransition(args.fromStatus, dupOf ? 'needs_review' : args.toStatus))
    || args.fromStatus === 'back_to_duty'
  const reviewRoute = !args.commitRpc && !args.expectedEmployee && !args.cancelRecordOnly && !recordOnly && !recordOnlySent && empPlan.kind !== 'revert' && !revertEdge
  // R1-B1: a REAL revert re-runs the newer-movement probe under the guard's row lock in gm_revert_movement's own transaction (the read above is only the early answer).
  const send = async (employee: CommitEmployee | null, linkedPlan: LinkedReversal | null, reason: string | null, rpcName: CommitRpcName = 'gm_revert_movement') => {
    const plan = buildCommitPlan({
      movementId: args.movementId,
      fromStatus: args.fromStatus,
      toStatus: dupOf ? 'needs_review' : args.toStatus,
      actorId: args.actorId,
      actorRole: args.actorRole,
      reason,
      update,
      employee,
      linked: linkedPlan,
    })
    // R3-B1: applied_seq is the apply order the plan was built from (a re-application of the same report takes a new one).
    // R2-B1: the checked RPC locks the movement row and refuses (record_edited, nothing written) when it no longer matches the record this plan was built from.
    const sentPlan = rpcName === 'gm_review_movement'
      ? buildReviewPayload({
          movementId: args.movementId, fromStatus: args.fromStatus, toStatus: dupOf ? 'needs_review' : args.toStatus,
          reason, dupOf, employee, row, resultingMovementId: args.resultingMovementId ?? null,
        })
      : rpcName === 'gm_revert_movement'
        ? buildRevertPayload({ movementId: args.movementId, fromStatus: args.fromStatus, toStatus: args.toStatus, reason, employee, row })
        : plan
    const reply = await (supabase as any).rpc(rpcName, { p: sentPlan })
    return {
      rpcStatus: reply.status as number | null | undefined,
      rpcErr: reply.error as { code?: unknown; message?: string } | null | undefined,
      outcome: mapCommitResult({ data: reply.data, error: reply.error, status: reply.status }, { commitRpc: rpcName, reverting: empPlan.kind === 'revert' }),
    }
  }
  // The record-only plan: the employee patch is ONLY the expected keys (the guard is compared under its lock, nothing about them is written)
  // and no linked walk-back (it would "un-return" a guard this commit explicitly does not move).
  const sendRecordOnly = (rec: PreparedRecordOnly) =>
    send({ id: row.guard_id, expected_status: rec.state.status, expected_detachment_id: rec.state.detachmentId }, null, rec.reasonText)
  const firstRpc: CommitRpcName = commitRpc ?? (reviewRoute ? 'gm_review_movement' : 'gm_revert_movement')
  let sent = recordOnlySent ? await sendRecordOnly(recordOnlySent) : await send(commitEmployee, linked, args.reason ?? null, firstRpc)
  // (a one-open-request race on the AO-cancel walk-back is retried inside gm_revert_movement, which answers linked = 'skipped')
  if (!recordOnlySent && guardedRevert && restoreState && (sent.outcome.kind === 'guard_conflict' || sent.outcome.kind === 'newer_movement') && sent.outcome.current) {
    // The guard is not where this movement put them. If they are ALREADY where the revert would put them, only the record needs cancelling:
    // ONE more call, record-only, compared against what the conflict reported (a conflict on THAT call is terminal, A5). Anywhere else: stop.
    const cur = sent.outcome.current
    if (cur.status !== null && sameGuardState(restoreState, { status: cur.status, detachmentId: cur.detachmentId })) {
      recordOnlySent = await prepareRecordOnly({ state: { status: cur.status, detachmentId: cur.detachmentId }, reason: 'already_there' })
      sent = await sendRecordOnly(recordOnlySent)
    } else {
      const newerRace = sent.outcome.kind === 'newer_movement' ? sent.outcome.newer : undefined
      console.error('[movement-transition] guard moved on since the movement, nothing committed', { movementId: args.movementId, code: newerRace ? 'newer_movement' : 'moved_on' })
      return guardMovedOnFailure(supabase as any, {
        movementId: args.movementId, guardId: row.guard_id, here: cur, restoreStatus: restoreState.status,
        reason: newerRace ? 'newer_movement' : 'moved_on', canCancelRecordOnly: canRecordOnly, toStatus: args.toStatus, newer: newerRace, guardName: undefined,
      })
    }
  }
  const { outcome, rpcStatus, rpcErr } = sent
  if (outcome.kind === 'one_open_rbtd') {
    // No walk-back in the sent plan (e.g. a resubmit of a row retyped into a request), or the retry above hit it again: nothing was written.
    console.error('[movement-transition] one-open-request rule refused the write, nothing committed', { movementId: args.movementId, code: '23505' })
    return { ok: false, error: ONE_OPEN_RBTD_REOPEN_MESSAGE }
  }
  if (outcome.kind === 'record_edited') {
    // R2-B1: an edit landed after the history check; an edited record never drives a revert (the same stop as the history check's record_edited).
    console.error('[movement-transition] revert stopped, nothing committed', { movementId: args.movementId, code: 'record_edited' })
    return guardMovedOnFailure(supabase as any, {
      movementId: args.movementId, guardId: row.guard_id, here: outcome.current, restoreStatus: restoreState?.status ?? '',
      reason: 'record_edited', canCancelRecordOnly: false, toStatus: args.toStatus, guardName: undefined,
    })
  }
  if (outcome.kind === 'newer_movement') {
    // Only a guarded revert reaches the checked RPC and the block above answers it; anything else is never a reply we asked for: fail closed.
    console.error('[movement-transition] unexpected newer-movement reply, nothing committed', { movementId: args.movementId, code: 'newer_movement' })
    return { ok: false, error: HISTORY_CHECK_FAILED_MESSAGE }
  }
  if (outcome.kind === 'unknown') {
    // A reply that does not PROVE the database rejected the write may still
    // have committed it (lost reply, gateway 5xx) — never report "not changed",
    // and never hand the raw error to the caller: a gateway reply is raw HTML.
    console.error('[movement-transition] status update outcome unknown', {
      movementId: args.movementId,
      status: rpcStatus,
      code: rpcErr?.code,
      error: rpcErr,
    })
    return { ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true }
  }
  if (outcome.kind === 'rejected') {
    // Proven rejection: the transaction rolled back, NOTHING was committed.
    console.error('[movement-transition] commit rejected, nothing committed', {
      movementId: args.movementId,
      status: rpcStatus,
      code: outcome.code,
    })
    return { ok: false, error: outcome.message }
  }
  if (outcome.kind === 'not_safe') {
    // The safe-cancel rule no longer holds under the guard's locks (the loans or the guard moved since the page loaded); nothing was written.
    console.error('[movement-transition] safe cancel refused, nothing committed', { movementId: args.movementId, code: 'not_safe' })
    return { ok: false, error: SAFE_CANCEL_STALE_MESSAGE }
  }
  if (outcome.kind === 'licence') {
    // The duty block refused under the guard's lock (nothing written): fixed sentence, ids only in the log.
    console.error('[movement-transition] licence refusal, nothing committed', { movementId: args.movementId, code: outcome.unprovable ? 'licence_unprovable' : 'licence_blocked' })
    return {
      ok: false,
      error: outcome.message,
      ...(outcome.info ? { licenceBlocked: { unprovable: outcome.unprovable, ...outcome.info } } : {}),
    }
  }
  if (outcome.kind === 'busy') {
    // A rolled-back SQLSTATE (lock timeout, deadlock, serialization failure, cancel): proven aborted, NOTHING committed. Before the
    // code was read ahead of the HTTP status this read "Outcome unknown", because PostgREST answers these with a 5xx.
    console.error('[movement-transition] commit rolled back (lock timeout or deadlock), nothing committed', {
      movementId: args.movementId,
      code: outcome.code,
    })
    return { ok: false, error: GUARD_RECORD_BUSY_MESSAGE }
  }
  if (outcome.kind === 'store_closed') {
    // The write would newly put a working guard on a terminated store; the RPC wrote nothing. Fixed text, ids only in the log.
    console.error('[movement-transition] closed-store refusal, nothing committed', { movementId: args.movementId, code: 'store_closed' })
    const kind = empPlan.kind === 'revert' ? 'revert' : 'apply'
    return closedStoreFailure({
      info: outcome,
      kind,
      canConfirm: kind === 'revert' && args.actorRole === 'admin',
      guardName: await readGuardName(supabase as any, row.guard_id),
      restoredStatus: kind === 'revert' ? (outcome.restoredStatus ?? (typeof empPlan.patch?.status === 'string' ? empPlan.patch.status : null)) : null,   // #3291 R3-B5: the database's own answer first
    })
  }
  if (outcome.kind === 'guard_conflict') {
    // The guard's status or detachment moved since the reviewer's page read it; the RPC wrote nothing. Fixed text, no retry.
    console.error('[movement-transition] guard record changed since it was read, nothing committed', {
      movementId: args.movementId,
      code: 'guard_status',
    })
    return { ok: false, error: GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE }
  }
  if (outcome.kind === 'conflict') {
    return {
      ok: false,
      error: `Movement ${args.movementId} is not in ${args.fromStatus} state (concurrent update?)`,
    }
  }

  // ── Committed. Post-commit effects only (nothing below writes to the DB) ─────
  if (recordOnlySent) {
    // A record-only commit is its own result (A3): nothing was restored, so no restoredWithoutStore / restoredStatus / revert warnings, no
    // linked follow-ups and no exit-undo inference (those read the ORIGINAL revert plan, which was not what committed).
    firePostCommitEffects({
      movementId: args.movementId,
      fromStatus: args.fromStatus,
      actualTo: args.toStatus,
      actorId: args.actorId,
      appliedToStatus: update.applied_to_status ?? null,
      duplicateOf: null,
      storeClosedUnassigned: null,
      revalidate: args.revalidate,
    })
    const guardName = await readGuardName(supabase as any, row.guard_id)
    return {
      ok: true,
      movementId: args.movementId,
      appliedToStatus: false,
      flaggedAsDuplicate: false,
      revertedToPriorState: false,
      followUp: leftAsIsFollowUp(recordOnlySent.reason, guardName, statusLabelOf(recordOnlySent.state.status), recordOnlySent.storeName, args.toStatus),
      leftAsIs: { status: recordOnlySent.state.status, reason: recordOnlySent.reason },
    }
  }
  // The database's answer beats the preflight's guess where the database derives the walk-back itself (the reverting route): 'updated' when the
  // request WAS walked back (whatever the preflight predicted), null when no linked request exists (never a warning), 'not_found' / 'skipped' when one
  // existed and was not walked back. The review route (an unapplied order's cancel) never sends a walk-back and answers null even when a request
  // is linked, so there the preflight's warning is the only signal left, and a walk-back the preflight built that this route did not act on at
  // all (no answer, #93) is not reversed either. On the reverting route a null answer stands: the database found no linked request.
  const walkBackUnreversed = outcome.linked === 'not_found' || outcome.linked === 'skipped'
  const linkNotActedOn = reviewRoute && linked !== null && outcome.linked !== 'updated'
  if (walkBackUnreversed || linkNotActedOn) {
    // The walk-back did not happen (the request moved on, the one-open-request rule refused it, or the route never sent it): the parent still committed.
    console.error('[rbtd] AO cancelled; the linked RBTD walk-back did not complete — manual reconciliation needed.', {
      movementId: args.movementId,
      linked: outcome.linked,
      ...(linkedId ? { rbtdId: linkedId } : {}),
    })
  }
  const preflightStands = preflightWarns && reviewRoute
  if (outcome.linked !== 'updated' && (preflightStands || walkBackUnreversed || linkNotActedOn)) followUps.push(FOLLOW_UP_RBTD_NOT_REVERSED)

  // The guard is back WITHOUT a store: the admin confirmed it, or an exit undo restored a status with no store to name (the
  // lifecycle trigger cleared it on exit). Say so, because a store-less guard is otherwise easy to lose track of.
  let restoredWithoutStore = false
  let storeLessSentence: string | null = null
  if (outcome.kind === 'committed' && outcome.storeClosedUnassigned) {
    storeLessSentence = restoredWithoutStoreFollowUp(await readGuardName(supabase as any, row.guard_id))
    followUps.push(storeLessSentence)
    restoredWithoutStore = true
  } else if (isExitUndoWithoutStore(empPlan, row.movement_type)) {
    const { name, detachmentId, ok } = await readGuardNameAndStore(supabase as any, row.guard_id)
    if (ok && detachmentId === null) {
      storeLessSentence = restoredWithoutStoreFollowUp(name)
      followUps.push(storeLessSentence)
      restoredWithoutStore = true
    }
  }

  firePostCommitEffects({
    movementId: args.movementId,
    fromStatus: args.fromStatus,
    actualTo: dupOf ? 'needs_review' : args.toStatus,
    actorId: args.actorId,
    appliedToStatus: update.applied_to_status ?? null,
    duplicateOf: dupOf,
    storeClosedUnassigned: outcome.kind === 'committed' ? (outcome.storeClosedUnassigned ?? null) : null,
    revalidate: args.revalidate,
  })
  if (outcome.linked === 'updated' && !linkedId) {
    // The database walked a request back that the preflight never identified (its own lookup failed): the warning is dropped, but this
    // request's audit / notification / revalidation cannot fire without its id.
    console.error('[rbtd] AO cancelled; the walk-back committed but the linked RBTD was not identified, its post-commit event was skipped.', { movementId: args.movementId })
  }
  if (outcome.linked === 'updated' && linkedId) {
    firePostCommitEffects({
      movementId: linkedId,
      fromStatus: 'back_to_duty',
      actualTo: 'approved_back_to_duty',
      actorId: args.actorId,
      appliedToStatus: linked?.update.applied_to_status ?? null,
      duplicateOf: null,
      storeClosedUnassigned: null,
      // Inherit the outer call's choice: a refreshing caller (the queue's
      // Cancel) must not get a second render from this fan-out.
      revalidate: args.revalidate,
    })
  }

  // The follow-ups minus the store-less sentence (a reassign supersedes that one), carried only when the guard IS store-less.
  const otherFollowUps = restoredWithoutStore ? followUps.filter((f) => f !== storeLessSentence) : []
  // #3291 R3-B5: the status the database wrote (it replaces a leave nothing holds any more), else the planned one
  const restoredStatusOut = (outcome.kind === 'committed' ? outcome.restoredStatus : undefined) ?? (typeof empPlan.patch?.status === 'string' ? empPlan.patch.status : undefined)
  return {
    ok: true,
    movementId: args.movementId,
    appliedToStatus: empPlan.kind === 'apply',
    flaggedAsDuplicate: !!dupOf,
    revertedToPriorState: empPlan.kind === 'revert',
    ...(followUps.length ? { followUp: followUps.join('; ') } : {}),
    ...(restoredWithoutStore ? { restoredWithoutStore: true as const } : {}),
    ...(otherFollowUps.length ? { otherFollowUp: otherFollowUps.join('; ') } : {}),
    ...(restoredWithoutStore && restoredStatusOut ? { restoredStatus: restoredStatusOut } : {}),
  }
}

// ---------------------------------------------------------------------------
// Pure plan builders + result mapping (exported for tests)
// ---------------------------------------------------------------------------

export type EmployeePatch = { status?: string; detachment_id?: string | null }

/**
 * The employees write that goes with a transition, or null for none.
 *   apply  — APPLYING transition, not dup-flagged, and the row update snapshots the guard (`applied_to_status`):
 *            flip employees.status (+ detachment_id for an AO / a borrowed move). Covers pending/needs_review →
 *            acknowledged|flagged|borrowed, flag applies like ack.
 *   revert — REVERTING transition of a row that was applied and has a recorded prior_status: put the snapshot back.
 *            Refuses partial reverts: a legacy row with no prior_status leaves employees untouched and says so
 *            through `followUp` (more honest than a detachment-only revert the UI couldn't tell from a full one).
 */
export function planEmployeePatch(input: {
  fromStatus: MovementStatus
  toStatus: MovementStatus
  dupOf: string | null
  row: Pick<
    MovementRow,
    'movement_type' | 'detachment_id' | 'applied_to_status' | 'prior_status' | 'prior_detachment_id' | 'borrowed_to_detachment_id'
  >
  /** True when the movement update snapshots the guard (`update.applied_to_status === true`). */
  appliedToStatus: boolean
}): { patch: EmployeePatch | null; kind: 'apply' | 'revert' | null; followUp?: string } {
  const { fromStatus, toStatus, dupOf, row } = input
  if (!dupOf && isApplyingTransition(fromStatus, toStatus) && input.appliedToStatus) {
    const nextStatus = statusForMovement(row.movement_type)
    if (nextStatus) {
      const patch: EmployeePatch = { status: nextStatus }
      if (row.movement_type === 'assignment_order' && row.detachment_id) {
        patch.detachment_id = row.detachment_id
      } else if (row.movement_type === 'on_duty_borrowed' && row.borrowed_to_detachment_id) {
        patch.detachment_id = row.borrowed_to_detachment_id
      }
      return { patch, kind: 'apply' }
    }
  }
  if (isRevertingTransition(fromStatus, toStatus) && row.applied_to_status === true) {
    if (row.prior_status !== null) {
      const patch: EmployeePatch = { status: row.prior_status }
      if (row.movement_type === 'assignment_order' || row.movement_type === 'on_duty_borrowed') {
        // prior_detachment_id may be null (the guard had no prior detachment).
        // Setting to null is the honest answer — admin sees "no detachment" and
        // reassigns. A prior store that has SINCE CLOSED is not null: detachments
        // are retired to 'terminated', never deleted, so nothing nulls it. The
        // commit's closed-store check (gm_closed_store_conflict) refuses that
        // restore and the admin may confirm "restore without a store".
        patch.detachment_id = row.prior_detachment_id ?? null
      }
      return { patch, kind: 'revert' }
    }
    return { patch: null, kind: null, followUp: FOLLOW_UP_PRIOR_STATE_MISSING }
  }
  return { patch: null, kind: null }
}

// ---------------------------------------------------------------------------
// #1752: a revert checks the guard first (pure helpers + the history reads)
// ---------------------------------------------------------------------------

/** Where a movement put the guard when it was applied. `detachmentId` is present only for the types whose apply also moved the store. */
export type AppliedGuardState = { status: string; detachmentId?: string | null }

/** The guard state an APPLIED movement left: `statusForMovement`, plus the store for an Assignment Order (its `detachment_id`) and a loan
 *  (`borrowed_to_detachment_id ?? prior_detachment_id`, the loanDestination rule). Null when the type applies no status. */
export function appliedStateOf(
  row: Pick<MovementRow, 'movement_type' | 'detachment_id' | 'borrowed_to_detachment_id' | 'prior_detachment_id'>,
): AppliedGuardState | null {
  const status = statusForMovement(row.movement_type)
  if (!status) return null
  if (row.movement_type === 'assignment_order') return { status, detachmentId: row.detachment_id }
  if (row.movement_type === 'on_duty_borrowed') return { status, detachmentId: row.borrowed_to_detachment_id ?? row.prior_detachment_id }
  return { status }
}

/** What a revert patch would leave the guard as: its status, and its store only when the patch names one (an AO / loan revert). */
export function restoreStateOf(patch: EmployeePatch): AppliedGuardState {
  return { status: patch.status as string, ...('detachment_id' in patch ? { detachmentId: patch.detachment_id ?? null } : {}) }
}

/** Same state? Status always; the store only when `a` carries one (a leave never moved it). A null store on `a` is a value: it must match a guard with none. */
export function sameGuardState(a: AppliedGuardState, b: { status: string | null; detachmentId?: string | null }): boolean {
  if (a.status !== b.status) return false
  return a.detachmentId === undefined || (a.detachmentId ?? null) === (b.detachmentId ?? null)
}

/** Whether the movement's own fields still prove where it put the guard (A1): its type and guard always, its store only for an assignment order / a loan (a status-only type never moved it, #2685). */
export type AppliedEvidence = 'trusted' | 'edited' | 'unknown'

/** One guard_movement_audit row, projected by `appliedStateEvidence` (PostgREST JSON arrows keep the snapshots small). */
export type AuditEvidenceRow = {
  op: string
  changed_at: string
  changed_fields: string[] | null
  old_applied: string | null
  new_applied: string | null
  new_type: string | null
  new_det: string | null
  new_borrowed: string | null
  /** The guard the row named at that moment (R1-B6): a corrected guard_id is an edit like a retyped movement. */
  new_guard: string | null
}

/** Edit-sensitive for EVERY movement type. */
const EDIT_SENSITIVE_FIELDS = ['movement_type', 'guard_id'] as const
/** Edit-sensitive only for a movement that moves the guard's store (an assignment order, a loan): a status-only type never moved it, so its store proves nothing (#2685). */
const STORE_SENSITIVE_FIELDS = ['detachment_id', 'borrowed_to_detachment_id'] as const
const MOVES_STORE_TYPES: readonly string[] = ['assignment_order', 'on_duty_borrowed']
const AUDIT_PAGE = 500
const isApplyEvent = (r: AuditEvidenceRow) => (r.op === 'insert' && r.new_applied === 'true') || (r.op === 'update' && r.old_applied !== 'true' && r.new_applied === 'true')
const AUDIT_OP_RANK: Record<string, number> = { insert: 0, update: 1, delete: 2 }

/**
 * The pure rule behind `appliedStateEvidence`. Reads ONLY the audit rows at or after the MOST RECENT apply event (an insert with
 * applied_to_status true, or an update taking it false → true): pending → re-acknowledge cycles clear and re-set the flag, and an edit made
 * while the row was pending is legitimate. `edited` when a later update changed the type or guard of a row that was applied (or its store, for
 * an assignment order / a loan: a leave, suspension or exit never moved the store and its revert restores status only, so a store edit proves
 * nothing there, #2685), or the apply-time snapshot differs from the current row in one of those fields. The movement type read is the CURRENT
 * row's (a retype after apply is already "edited" through movement_type). No apply event on file (a row from before the audit, 2026-05-13)
 * is trusted: that is the stated limit of this check.
 */
export function classifyAppliedEvidence(
  rows: ReadonlyArray<AuditEvidenceRow>,
  current: Pick<MovementRow, 'movement_type' | 'detachment_id' | 'borrowed_to_detachment_id' | 'guard_id'>,
): 'trusted' | 'edited' {
  const ordered = rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.changed_at < b.r.changed_at ? -1 : a.r.changed_at > b.r.changed_at ? 1 : (AUDIT_OP_RANK[a.r.op] ?? 3) - (AUDIT_OP_RANK[b.r.op] ?? 3) || a.i - b.i))
    .map((x) => x.r)
  let k = -1
  ordered.forEach((r, i) => { if (isApplyEvent(r)) k = i })
  if (k < 0) return 'trusted'
  const movesStore = MOVES_STORE_TYPES.includes(current.movement_type as string)
  const sensitive: readonly string[] = movesStore ? [...EDIT_SENSITIVE_FIELDS, ...STORE_SENSITIVE_FIELDS] : EDIT_SENSITIVE_FIELDS
  for (const r of ordered.slice(k)) {
    if (r.op === 'update' && r.old_applied === 'true' && (r.changed_fields ?? []).some((c) => sensitive.includes(c))) return 'edited'
  }
  const snap = ordered[k]
  if (
    (snap.new_type ?? null) !== (current.movement_type ?? null)
    || (movesStore && ((snap.new_det ?? null) !== (current.detachment_id ?? null) || (snap.new_borrowed ?? null) !== (current.borrowed_to_detachment_id ?? null)))
    || (snap.new_guard ?? null) !== (current.guard_id ?? null)
  ) return 'edited'
  return 'trusted'
}

/** Reads the movement's audit history (admin-tier SELECT) and classifies it; a read error is `unknown` (never "trusted"). */
export async function appliedStateEvidence(
  supabase: any,
  movementId: string,
  current: Pick<MovementRow, 'movement_type' | 'detachment_id' | 'borrowed_to_detachment_id' | 'guard_id'>,
): Promise<AppliedEvidence> {
  const { data, error } = await supabase
    .from('guard_movement_audit')
    .select('op, changed_at, changed_fields, old_applied:old_row->>applied_to_status, new_applied:new_row->>applied_to_status, new_type:new_row->>movement_type, new_det:new_row->>detachment_id, new_borrowed:new_row->>borrowed_to_detachment_id, new_guard:new_row->>guard_id')
    .eq('movement_id', movementId)
    .order('changed_at', { ascending: false })
    .limit(AUDIT_PAGE)
  if (error || !Array.isArray(data)) {
    console.error('[movement-transition] audit history read failed', { movementId, code: error?.code ?? 'no_data' })
    return 'unknown'
  }
  const verdict = classifyAppliedEvidence(data as AuditEvidenceRow[], current)
  // R1-B5: a FULL page with no apply event in it is a truncated history, not a row from before the audit: never "trusted" (h18).
  if (verdict === 'trusted' && data.length >= AUDIT_PAGE && !(data as AuditEvidenceRow[]).some(isApplyEvent)) return 'unknown'
  return verdict
}

type NewerMovement = { type: string; date: string | null }

const ts = (a: string, b: string): number => (Date.parse(a) - Date.parse(b)) || (a < b ? -1 : a > b ? 1 : 0)

/** When each movement was last APPLIED, from the audit (an insert with applied_to_status true, or an update taking it false -> true). A
 *  re-flag / re-acknowledge re-stamps `reviewed_at` without re-applying, so that stamp is not the application time (R1-B3). Movements with
 *  no apply event on file (before the audit) are absent from the map. Null = a read failed. */
async function latestApplyTimes(supabase: any, ids: string[]): Promise<Map<string, string> | null> {
  const out = new Map<string, string>()
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50)
    const base = () => supabase.from('guard_movement_audit').select('movement_id, changed_at').in('movement_id', chunk).eq('new_row->>applied_to_status', 'true')
    const [ins, upd] = await Promise.all([base().eq('op', 'insert'), base().eq('op', 'update').neq('old_row->>applied_to_status', 'true')])
    for (const r of [ins, upd]) {
      if (r.error || !Array.isArray(r.data)) return null
      for (const e of r.data as Array<{ movement_id: string; changed_at: string }>) {
        const have = out.get(e.movement_id)
        if (!have || ts(e.changed_at, have) > 0) out.set(e.movement_id, e.changed_at)
      }
    }
  }
  return out
}

/** A6: another LIVE movement of the same guard, applied later than this one. When BOTH rows carry `applied_seq` (R2-B2: taken at row-write time under
 *  the guard's lock, so it is the order the applications really serialized in; changed_at is the START of the writing transaction) the higher one is
 *  later. With exactly one of them stamped (#2703) the stamped one is later: a stamped application follows an unstamped one. Otherwise the latest apply event of each (R1-B3), else its `reviewed_at`, else its `created_at` (a Guard Request materialization has no
 *  reviewed_at; R1-B2); ties by created_at then id. Null = none. */
async function newerLiveMovement(supabase: any, movementId: string, row: MovementRow): Promise<NewerMovement | null | 'unknown'> {
  const created = row.created_at
  if (!created) return null // cannot be ordered (a stamp is never null on a real row): nothing to compare
  const { data, error } = await supabase
    .from('guard_movement_reports')
    .select('id, movement_type, effective_date, reviewed_at, created_at, applied_seq')
    .eq('guard_id', row.guard_id)
    .eq('applied_to_status', true)
    .not('review_status', 'in', '(cancelled,withdrawn)')
    .neq('id', movementId)
    .order('created_at', { ascending: false })
    .limit(1000)
  if (error || !Array.isArray(data) || data.length >= 1000) {
    console.error('[movement-transition] newer-movement read failed', { movementId, code: error?.code ?? 'no_data' })
    return 'unknown'
  }
  type Cand = { id: string; movement_type?: string; effective_date?: string | null; reviewed_at?: string | null; created_at?: string | null; applied_seq?: number | string | null }
  const cands = (data as Cand[]).filter((c) => !!c.created_at)
  if (cands.length === 0) return null
  const applied = await latestApplyTimes(supabase, [movementId, ...cands.map((c) => c.id)])
  if (!applied) {
    console.error('[movement-transition] newer-movement read failed', { movementId, code: 'apply_events' })
    return 'unknown'
  }
  const stamp = (id: string, reviewed: string | null | undefined, made: string) => applied.get(id) ?? reviewed ?? made
  const mine = stamp(movementId, row.reviewed_at, created)
  const seqOf = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
  const mineSeq = seqOf(row.applied_seq)
  let best: { c: Cand; t: string; seq: number | null } | null = null
  for (const c of cands) {
    const t = stamp(c.id, c.reviewed_at, c.created_at as string)
    const seq = seqOf(c.applied_seq)
    // #2703: exactly one side stamped: the stamped application followed the unstamped one (a legacy row, or a transaction that began before the sequence existed)
    const c0 = seq !== null && mineSeq !== null
      ? Math.sign(seq - mineSeq)
      : seq !== null || mineSeq !== null
        ? (seq !== null ? 1 : -1)
        : ts(t, mine) || ts(c.created_at as string, created) || (c.id > movementId ? 1 : c.id < movementId ? -1 : 0)
    if (c0 <= 0) continue
    // which newer movement is named: by number when both carry one, else by time
    if (!best || (seq !== null || best.seq !== null ? (seq ?? -1) > (best.seq ?? -1) : ts(t, best.t) > 0)) best = { c, t, seq }
  }
  return best ? { type: String(best.c.movement_type ?? ''), date: best.c.effective_date ?? null } : null
}

type RevertStop = { reason: 'record_edited' | 'newer_movement'; newer?: NewerMovement }

/** The two reads an admin's revert owes before it may touch the guard: edited (A1) first, then a newer live movement (A6, trusted rows only). */
async function revertStopCheck(supabase: any, movementId: string, row: MovementRow): Promise<RevertStop | null | 'unknown'> {
  const evidence = await appliedStateEvidence(supabase, movementId, row)
  if (evidence === 'unknown') return 'unknown'
  if (evidence === 'edited') return { reason: 'record_edited' }
  const newer = await newerLiveMovement(supabase, movementId, row)
  if (newer === 'unknown') return 'unknown'
  return newer ? { reason: 'newer_movement', newer } : null
}

type RecordOnlyPlan = { state: { status: string; detachmentId: string | null }; reason: 'already_there' | 'record_only' }
type PreparedRecordOnly = RecordOnlyPlan & { storeName: string | null; reasonText: string }

function statusLabelOf(status: string | null | undefined): string {
  if (!status) return 'no status'
  return (STATUS_LABELS as Record<string, string>)[status] ?? status.replace(/_/g, ' ')
}

/** The guard's name + current status and store with the CALLER's client (RLS decides what is visible). `ok` false = unreadable. */
async function readGuardNow(
  supabase: any,
  guardId: string,
): Promise<{ ok: boolean; name: string | null; status: string | null; detachmentId: string | null }> {
  const { data, error } = await supabase.from('employees').select('full_name, status, detachment_id').eq('id', guardId).maybeSingle()
  if (error || !data) return { ok: false, name: null, status: null, detachmentId: null }
  return {
    ok: true,
    name: typeof data.full_name === 'string' && data.full_name ? data.full_name : null,
    status: typeof data.status === 'string' ? data.status : null,
    detachmentId: data.detachment_id ?? null,
  }
}

/** A store's name for a sentence. Null id = the guard has no store (null); an id whose name cannot be read is worded neutrally. */
async function readStoreName(supabase: any, detachmentId: string | null): Promise<string | null> {
  if (!detachmentId) return null
  const { data } = await supabase.from('detachments').select('name').eq('id', detachmentId).maybeSingle()
  return typeof data?.name === 'string' && data.name.length > 0 ? data.name : 'an unnamed store'
}

const LEAVE_SNAPSHOTS = new Set(['on_vacation_leave', 'swap_day_off', 'consecutive_day_off'])

/**
 * #3291 R3-B5: the status a revert would write NOW. A snapshot that names a vacation / day-off is replaced by the database (gm_leave_still_held, under the guard's lock) with the status of whatever still
 * holds the guard, or on_duty when nothing does; the dialogs that name the restore (the moved-on stop, the closed-store pre-check) ask the same function so they never name a leave that will not be written.
 * An unlocked read, informational only: the commit decides. Any read problem answers the planned status.
 */
async function effectiveRestoreStatus(supabase: any, guardId: string, movementId: string, planned: string): Promise<string> {
  if (!LEAVE_SNAPSHOTS.has(planned)) return planned
  const { data, error } = await supabase.rpc('gm_leave_still_held', { p_guard_id: guardId, p_status: planned, p_exclude_movement: movementId })
  if (error) return planned
  return typeof data === 'string' && data.length > 0 ? data : 'on_duty'
}

/** The stop the admin / supervisor sees: nothing was changed. */
async function guardMovedOnFailure(
  supabase: any,
  input: {
    /** With the movement, `restoreStatus` is the status the database would write now (#3291 R3-B5); without it, the planned one. */
    movementId?: string
    guardId: string
    here: { status: string | null; detachmentId: string | null }
    restoreStatus: string
    reason: GuardMovedOnInfo['reason']
    canCancelRecordOnly: boolean
    toStatus: string
    newer?: NewerMovement
    /** undefined = read it; null = already read, unknown. */
    guardName?: string | null
  },
): Promise<{ ok: false; error: string; guardMovedOn: GuardMovedOnInfo }> {
  const guardName = input.guardName === undefined ? await readGuardName(supabase, input.guardId) : input.guardName
  const storeName = await readStoreName(supabase, input.here.detachmentId)
  const statusLabel = statusLabelOf(input.here.status)
  const restoreStatus = input.movementId ? await effectiveRestoreStatus(supabase, input.guardId, input.movementId, input.restoreStatus) : input.restoreStatus
  const restoreLabel = statusLabelOf(restoreStatus)
  const error =
    input.reason === 'record_edited' ? recordEditedMessage(guardName, statusLabel, storeName)
    : input.reason === 'newer_movement'
      ? newerMovementMessage(
          guardName,
          MOVEMENT_LABEL[input.newer?.type ?? ''] ?? (input.newer?.type ?? 'movement').replace(/_/g, ' '),
          input.newer?.date ? formatDatePHT(input.newer.date) : 'undated',
          restoreLabel,
          statusLabel,
          storeName,
          input.toStatus,
        )
      : guardMovedOnMessage(guardName, statusLabel, storeName, restoreLabel, input.toStatus)
  return {
    ok: false,
    error,
    guardMovedOn: {
      guardName,
      currentStatus: input.here.status ?? '',
      currentDetachmentId: input.here.detachmentId,
      currentDetachmentName: storeName,
      restoreStatus,
      canCancelRecordOnly: input.canCancelRecordOnly,
      toStatus: input.toStatus,
      reason: input.reason,
    },
  }
}

type AuditRow = {
  from_status: string
  to_status: string
  actor_id: string | null
  actor_role: string
  reason: string | null
}

export type LinkedReversal = {
  id: string
  update: Record<string, unknown>
  audit: AuditRow
}

/** The AO-cancel walk-back of the linked RBTD: back_to_duty → approved_back_to_duty. Mirrors what the recursive
 *  transition used to write: re-stamp the reviewer, re-snapshot which leave the guard returns from, clear the link to the
 *  cancelled AO. `employeeStatusAfter` MUST be the guard's status AFTER the parent's revert (never the pre-revert read). */
export function buildLinkedReversal(input: {
  linkedId: string
  rbtdLeaveType: string | null
  employeeStatusAfter: string | null
  actorId: string | null
  actorRole: MovementActorRole
  now: string
}): LinkedReversal {
  return {
    id: input.linkedId,
    update: {
      review_status: 'approved_back_to_duty',
      reviewer_id: input.actorId,
      reviewed_at: input.now,
      prior_status: priorStatusForApproval({
        rbtd_leave_type: input.rbtdLeaveType,
        employee_status: input.employeeStatusAfter,
      }),
      resulting_movement_id: null,
    },
    audit: {
      from_status: 'back_to_duty',
      to_status: 'approved_back_to_duty',
      actor_id: input.actorId,
      actor_role: input.actorRole,
      reason: null,
    },
  }
}

/**
 * The employees object of gm_commit_transition's payload. `expected_status` / `expected_detachment_id` are the guard's state the
 * reviewer's page read (the very values stored in `update.prior_status` / `update.prior_detachment_id`); the RPC compares each under
 * the guard's row lock and answers `conflict` / `guard_status` when either moved. Present ONLY on an APPLYING plan: a key that is
 * ABSENT means "no check" (a revert, an older client), and `null` is a value that must match a guard with no status / detachment.
 */
export type CommitEmployee = {
  id: string
  expected_status?: string | null
  expected_detachment_id?: string | null
  /** A compare-only employee object (`id` + `expected_status` only): lock the guard and check its status, write nothing to it. */
  check_only?: true
  /** The admin's closed-store confirm: restore the status but leave the guard without a store. Sent ONLY on a reverting plan, by an admin,
   *  after a refusal; the RPC ignores it on any other transition (#1778). */
  unassign_if_store_closed?: true
  /** A Deployment editor's licence override reason (trimmed, non-blank); sent on an apply or a revert, decided in SQL. */
  licence_override_reason?: string
} & EmployeePatch

export type CommitPlan = {
  id: string
  from: MovementStatus
  update: Record<string, unknown>
  employee: CommitEmployee | null
  linked: LinkedReversal | null
  audit: AuditRow
}

/** The `p` argument of gm_commit_transition. `toStatus` is the row's ACTUAL new state (needs_review on a dup park). */
export function buildCommitPlan(input: {
  movementId: string
  fromStatus: MovementStatus
  toStatus: MovementStatus
  actorId: string | null
  actorRole: MovementActorRole
  reason: string | null
  update: Record<string, unknown>
  employee: CommitEmployee | null
  linked: LinkedReversal | null
}): CommitPlan {
  return {
    id: input.movementId,
    from: input.fromStatus,
    update: input.update,
    employee: input.employee,
    linked: input.linked,
    audit: {
      from_status: input.fromStatus,
      to_status: input.toStatus,
      actor_id: input.actorId,
      actor_role: input.actorRole,
      reason: input.reason,
    },
  }
}

/** The keys gm_review_movement accepts (#2900 PR 2; any other key is refused with 22023). Pinned to the contract by a vitest. The funnel never
 *  sends `unassign_if_store_closed` here (it belongs to a REVERT, which has its own RPC until PR 3); the database still accepts it. */
export const REVIEW_MOVEMENT_KEYS = [
  'id', 'from', 'to_status', 'expected_status', 'expected_detachment_id', 'expected_movement_type', 'expected_movement_guard_id',
  'expected_movement_detachment_id', 'expected_movement_borrowed_to_detachment_id', 'expected_movement_effective_date', 'unassign_if_store_closed', 'licence_override_reason', 'reason', 'reviewer_notes', 'duplicate_of', 'resulting_movement_id',
] as const

export type ReviewPayload = {
  id: string
  from: MovementStatus
  to_status: MovementStatus
  expected_status?: string | null
  expected_detachment_id?: string | null
  /** The movement facts the page read (R1-B1): a retype or re-destination since is the plain conflict, nothing written. */
  expected_movement_type: string
  expected_movement_guard_id: string
  expected_movement_detachment_id: string | null
  expected_movement_borrowed_to_detachment_id: string | null
  /** The date the duplicate check ran on (R1-B5): an edit of the date alone since is the plain conflict, so the check runs again on the new date. */
  expected_movement_effective_date: string
  licence_override_reason?: string
  reason?: string
  reviewer_notes?: string
  /** Only on a duplicate park: the oldest live twin the funnel found (the database re-derives it and refuses any other). */
  duplicate_of?: string
  /** Only on the back-to-duty close: the assignment order that returned the guard; the database validates it under the guard's lock (bad_link). */
  resulting_movement_id?: string
}

/**
 * The `p` argument of gm_review_movement: the page's facts only. No update / audit / employee objects and no actor: the database derives
 * those from the locked rows and the session. A key is OMITTED rather than sent undefined. `expected_status` / `expected_detachment_id`
 * keep CommitEmployee's meaning: an ABSENT key = no check, `null` = the guard must have none. `toStatus` is the row's ACTUAL new state
 * (needs_review on a duplicate park).
 */
export function buildReviewPayload(input: {
  movementId: string
  fromStatus: MovementStatus
  toStatus: MovementStatus
  reason: string | null
  dupOf: string | null
  employee: CommitEmployee | null
  /** The close edge only: the order the request is closed with. */
  resultingMovementId?: string | null
  /** The movement as the funnel read it. */
  row: Pick<MovementRow, 'movement_type' | 'guard_id' | 'detachment_id' | 'borrowed_to_detachment_id' | 'effective_date'>
}): ReviewPayload {
  const { employee } = input
  const p: ReviewPayload = {
    id: input.movementId, from: input.fromStatus, to_status: input.toStatus,
    expected_movement_type: input.row.movement_type, expected_movement_guard_id: input.row.guard_id,
    expected_movement_detachment_id: input.row.detachment_id ?? null, expected_movement_borrowed_to_detachment_id: input.row.borrowed_to_detachment_id ?? null,
    expected_movement_effective_date: input.row.effective_date,
  }
  if (employee && 'expected_status' in employee && employee.expected_status !== undefined) p.expected_status = employee.expected_status
  if (employee && 'expected_detachment_id' in employee && employee.expected_detachment_id !== undefined) p.expected_detachment_id = employee.expected_detachment_id
  if (employee?.licence_override_reason) p.licence_override_reason = employee.licence_override_reason
  if (typeof input.reason === 'string') p.reason = input.reason
  if (input.toStatus === 'back_to_duty' && input.resultingMovementId) p.resulting_movement_id = input.resultingMovementId
  // A flag / approval reason becomes the reviewer's notes inside the database (from `reason`); only the duplicate park names its own note.
  if (input.dupOf) {
    p.duplicate_of = input.dupOf
    p.reviewer_notes = DUP_AUTOFLAG_NOTES
  }
  return p
}

/** The keys gm_revert_movement accepts (#2900 PR 3; any other key is 22023). Pinned to the contract by a vitest. */
export const REVERT_MOVEMENT_KEYS = [
  'id', 'from', 'to_status', 'expected_movement', 'record_only', 'expected_status', 'expected_detachment_id', 'unassign_if_store_closed', 'licence_override_reason', 'reason',
] as const

export type RevertPayload = {
  id: string
  from: MovementStatus
  to_status: MovementStatus
  /** The five facts the page read; a retype, re-destination, guard change or re-application since is the record_edited conflict (nothing written). */
  expected_movement: { movement_type: string; detachment_id: string | null; borrowed_to_detachment_id: string | null; guard_id: string; applied_seq: string | number | null }
  /** Record-only answer: the guard state the dialog showed, compared under the lock. */
  record_only?: true
  expected_status?: string | null
  expected_detachment_id?: string | null
  unassign_if_store_closed?: true
  licence_override_reason?: string
  reason?: string
}

/**
 * The `p` argument of gm_revert_movement: ids, intent and the facts the page read. No update / employee / audit / linked objects and no actor: the database derives them from the locked
 * row (its stored prior state) and the session. A record-only plan is an employee object that carries only the expected guard state.
 */
export function buildRevertPayload(input: {
  movementId: string
  fromStatus: MovementStatus
  toStatus: MovementStatus
  reason: string | null
  employee: CommitEmployee | null
  row: Pick<MovementRow, 'movement_type' | 'guard_id' | 'detachment_id' | 'borrowed_to_detachment_id' | 'applied_seq'>
}): RevertPayload {
  const { employee, row } = input
  const p: RevertPayload = {
    id: input.movementId, from: input.fromStatus, to_status: input.toStatus,
    expected_movement: { movement_type: row.movement_type, detachment_id: row.detachment_id ?? null, borrowed_to_detachment_id: row.borrowed_to_detachment_id ?? null, guard_id: row.guard_id, applied_seq: row.applied_seq ?? null },
  }
  if (employee && !('status' in employee) && 'expected_status' in employee) {
    p.record_only = true
    p.expected_status = employee.expected_status ?? null
    p.expected_detachment_id = employee.expected_detachment_id ?? null
  }
  if (employee?.unassign_if_store_closed) p.unassign_if_store_closed = true
  if (employee?.licence_override_reason) p.licence_override_reason = employee.licence_override_reason
  if (typeof input.reason === 'string') p.reason = input.reason
  return p
}

export type CommitOutcome =
  | {
      kind: 'committed'
      linked: 'updated' | 'not_found' | 'skipped' | null
      /** Present only when the admin's confirm was honored: the closed store the guard was taken off (the status was restored, the store cleared). */
      storeClosedUnassigned?: string
      /** #3291 R3-B5: the status the database really wrote, when it replaced the snapshot (a leave nothing holds any more became the winning holder's status or on_duty). */
      restoredStatus?: string
    }
  /** The closed-store guard refused: the write would newly put a working guard on a terminated store. Nothing was written.
   *  `restoredStatus` (#3291 R3-B5): the status the confirm would restore, when it is not the snapshot the plan named. */
  | ({ kind: 'store_closed'; restoredStatus?: string } & ClosedStoreInfo)
  /** The movement is no longer in `from` (someone else moved it). Nothing was written. */
  | { kind: 'conflict' }
  /** The guard's status or detachment moved since the caller read it (reply `conflict` + `reason: 'guard_status'`). Nothing was written.
   *  `current` is the guard's state the RPC found under its lock (absent from an older reply). */
  | { kind: 'guard_conflict'; current?: { status: string | null; detachmentId: string | null } }
  /** gm_revert_movement only: a newer live movement of the guard was committed after the early read; nothing was written. */
  | { kind: 'newer_movement'; newer: { type: string; date: string | null }; current: { status: string | null; detachmentId: string | null } }
  /** gm_revert_movement only: the movement was edited after the plan was built (its type, store or guard differ under the lock); nothing was written. */
  | { kind: 'record_edited'; current: { status: string | null; detachmentId: string | null } }
  /** A rolled-back SQLSTATE (lock timeout, deadlock, serialization failure, cancel): the transaction aborted, nothing was written. */
  | { kind: 'busy'; code: string }
  /** gm_cancel_loan_safely only: the safe-cancel rule did not hold under the guard's locks. Nothing was written. */
  | { kind: 'not_safe' }
  /** The expired-licence duty block refused and NOTHING was written: a posting (`licence_blocked`), a reversal the ledger cannot prove
   *  (`licence_unprovable`), or a raised EWL01 (the safety net: `info` null, no box can be offered). `message` is the fixed sentence. */
  | { kind: 'licence'; unprovable: boolean; info: LicenceBlockInfo | null; message: string }
  | { kind: 'rejected'; message: string; code: string }
  /** A proven 23505 naming the one-open-back-to-duty-request index (gmr_one_open_rbtd_per_guard): the whole commit rolled back. */
  | { kind: 'one_open_rbtd' }
  | { kind: 'unknown' }

/** Reads the reply of gm_commit_transition. A reply that cannot PROVE the outcome (lost reply, gateway 5xx, a 4xx with no
 *  database code, an unrecognisable body) is `unknown`; a proven database rejection means the transaction rolled back.
 *  Precedence: the CODE before the HTTP status (a rolled-back SQLSTATE is `busy` at any status, once a lost reply, `status 0`, is
 *  ruled out), then a definite 4xx rejection, then `unknown`.
 *  `store_closed` is decided in SQL by `gm_closed_store_conflict` (migration 20261111210000_*, called from
 *  gm_commit_transition under the guard's row lock); this only maps its reply, it never re-derives the predicate. */
export function mapCommitResult(
  reply: {
    data: unknown
    error: { code?: unknown; message?: string } | null | undefined
    status: number | null | undefined
  },
  opts?: { commitRpc?: CommitRpcName; reverting?: boolean },
): CommitOutcome {
  if (reply.error) {
    // A transport failure proves nothing, whatever the error object says; any other reply carrying a rolled-back SQLSTATE aborted.
    if (reply.status !== 0 && isRolledBackDbError(reply.error)) return { kind: 'busy', code: String(reply.error.code) }
    if (!isDefiniteDbRejection(reply.error, reply.status)) return { kind: 'unknown' }
    const code = String(reply.error.code)
    // The trigger's safety net (EWL01): a revert of an expired person nothing proved is the fixed undo sentence (it rolled back whole);
    // a raised posting keeps the trigger's own fixed text ("Licence expired on …" / "No licence expiry date on file").
    if (code === LICENCE_BLOCK_CODE) {
      const text = typeof reply.error.message === 'string' ? reply.error.message.trim() : ''
      const own = /^(Licence expired on |No licence expiry date on file)/.test(text) ? text : LICENCE_UNDO_REFUSED_MESSAGE
      return { kind: 'licence', unprovable: opts?.reverting === true, info: null, message: opts?.reverting === true ? LICENCE_UNDO_REFUSED_MESSAGE : own }
    }
    if (code === '23505' && isOneOpenRbtdViolation(reply.error)) return { kind: 'one_open_rbtd' }
    // Refusals get user-facing copy: the raw text names SQL internals. P0002 has its own wording; every other definite
    // rejection code gets the fixed refusal text (the row guard's five keys, their own). The code is logged by the caller.
    // The auto-filed Resignation's row guard raises `<key>: <text>`: the key picks the fixed text (its refusals are the same SQLSTATE family).
    const reviewRefusal = code === '22023' && (opts?.commitRpc === 'gm_review_movement' || opts?.commitRpc === 'gm_revert_movement') ? reviewMovementRefusal(reply.error) : null
    const message = code === 'P0002' ? GUARD_RECORD_NOT_UPDATED_MESSAGE : (reviewRefusal ?? resignationSweepRefusal(reply.error) ?? COMMIT_REFUSED_MESSAGE)
    return { kind: 'rejected', message, code }
  }
  const d = reply.data as { status?: unknown; reason?: unknown; linked?: unknown } | null | undefined
  // `not_safe` is the safe cancel's own reply; from any other RPC it is not a reply we know, so it stays unknown.
  if (d?.status === 'not_safe' && opts?.commitRpc === 'gm_cancel_loan_safely') return { kind: 'not_safe' }
  if (d?.status === 'conflict') {
    if (d.reason === 'guard_status') {
      const c = d as { current_status?: unknown; current_detachment_id?: unknown }
      return 'current_status' in c && 'current_detachment_id' in c
        ? {
            kind: 'guard_conflict',
            current: {
              status: typeof c.current_status === 'string' ? c.current_status : null,
              detachmentId: typeof c.current_detachment_id === 'string' ? c.current_detachment_id : null,
            },
          }
        : { kind: 'guard_conflict' }
    }
    if (d.reason === 'newer_movement' && opts?.commitRpc === 'gm_revert_movement') {
      const n = d as { newer_type?: unknown; newer_date?: unknown; current_status?: unknown; current_detachment_id?: unknown }
      return {
        kind: 'newer_movement',
        newer: { type: typeof n.newer_type === 'string' ? n.newer_type : '', date: typeof n.newer_date === 'string' ? n.newer_date : null },
        current: { status: typeof n.current_status === 'string' ? n.current_status : null, detachmentId: typeof n.current_detachment_id === 'string' ? n.current_detachment_id : null },
      }
    }
    if (d.reason === 'record_edited' && opts?.commitRpc === 'gm_revert_movement') {
      const n = d as { current_status?: unknown; current_detachment_id?: unknown }
      return { kind: 'record_edited', current: { status: typeof n.current_status === 'string' ? n.current_status : null, detachmentId: typeof n.current_detachment_id === 'string' ? n.current_detachment_id : null } }
    }
    if (d.reason === 'store_closed') {
      const rs = (d as { restored_status?: unknown }).restored_status
      return { kind: 'store_closed', ...parseClosedStoreReply(d), ...(typeof rs === 'string' && rs.length > 0 ? { restoredStatus: rs } : {}) }
    }
    const lic = parseLicenceConflict(d)
    if (lic) {
      const unprovable = lic.kind === 'unprovable'
      return { kind: 'licence', unprovable, info: lic.info, message: unprovable ? LICENCE_UNDO_REFUSED_MESSAGE : licenceBlockMessage(lic.info.state, lic.info.date) }
    }
    return { kind: 'conflict' }
  }
  if (d?.status === 'committed') {
    const unassigned = (d as { store_closed_unassigned?: unknown }).store_closed_unassigned
    const restored = (d as { restored_status?: unknown }).restored_status
    return {
      kind: 'committed',
      linked: d.linked === 'updated' || d.linked === 'not_found' || d.linked === 'skipped' ? d.linked : null,
      ...(typeof unassigned === 'string' && unassigned.length > 0 ? { storeClosedUnassigned: unassigned } : {}),
      ...(typeof restored === 'string' && restored.length > 0 ? { restoredStatus: restored } : {}),
    }
  }
  return { kind: 'unknown' }
}

// ---------------------------------------------------------------------------
// Closed-store helpers (#1778; the decision itself is SQL's: gm_closed_store_conflict)
// ---------------------------------------------------------------------------

/** True when the guard has ANOTHER open back-to-duty request (not `exceptId`) or the look fails: the walk-back must not reopen a closed one then. */
async function anotherOpenRbtd(supabase: any, guardId: string, exceptId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('guard_movement_reports')
    .select('id')
    .eq('guard_id', guardId)
    .eq('movement_type', 'request_back_to_duty')
    .in('review_status', OPEN_RBTD_STATUSES as unknown as string[])
  if (error) return true
  const rows: Array<{ id?: string }> = Array.isArray(data) ? data : data ? [data] : []
  return rows.some((r) => r.id !== exceptId)
}

/** The guard's name, or null when the read fails (callers fall back to neutral words; a failed read never changes an outcome). */
async function readGuardName(supabase: any, guardId: string): Promise<string | null> {
  const { data } = await supabase.from('employees').select('full_name').eq('id', guardId).maybeSingle()
  return typeof data?.full_name === 'string' && data.full_name.length > 0 ? data.full_name : null
}

async function readGuardNameAndStore(
  supabase: any,
  guardId: string,
): Promise<{ ok: boolean; name: string | null; detachmentId: string | null }> {
  const { data, error } = await supabase.from('employees').select('full_name, detachment_id').eq('id', guardId).maybeSingle()
  if (error || !data) return { ok: false, name: null, detachmentId: null }
  return { ok: true, name: typeof data.full_name === 'string' && data.full_name ? data.full_name : null, detachmentId: data.detachment_id ?? null }
}

function closedStoreFailure(input: { info: ClosedStoreInfo; kind: 'revert' | 'apply'; canConfirm: boolean; guardName: string | null; restoredStatus?: string | null }): {
  ok: false
  error: string
  storeClosed: StoreClosedInfo
} {
  const { info, kind, canConfirm, guardName } = input
  const storeClosed: StoreClosedInfo = {
    kind, canConfirm, guardName,
    detachmentId: info.detachmentId, detachmentName: info.detachmentName, endDate: info.endDate,
    ...(input.restoredStatus ? { restoredStatus: input.restoredStatus } : {}),
  }
  return { ok: false, error: closedStoreMessage(storeClosed), storeClosed }
}

/**
 * Non-admin pre-check (Design 8): would this revert patch NEWLY put the guard on a terminated store? Reads the guard's current
 * record and the resulting store with the caller's own (RLS) client and asks the TS twin of the SQL predicate. Fails OPEN on any read
 * problem: for an admin the RPC is the enforcement, and a non-admin cannot write the guard anyway.
 */
async function closedStorePreCheck(supabase: any, guardId: string, patch: EmployeePatch): Promise<ClosedStoreInfo | null> {
  const { data: cur, error: curErr } = await supabase.from('employees').select('status, detachment_id').eq('id', guardId).maybeSingle()
  if (curErr || !cur) return null
  const newDet: string | null = 'detachment_id' in patch ? (patch.detachment_id ?? null) : (cur.detachment_id ?? null)
  if (!newDet) return null
  const { data: det, error: detErr } = await supabase.from('detachments').select('name, status, end_date').eq('id', newDet).maybeSingle()
  if (detErr || !det) return null
  const hit = wouldPutGuardOnClosedStore({
    curStatus: cur.status ?? null,
    curDetachmentId: cur.detachment_id ?? null,
    newStatus: 'status' in patch ? (patch.status ?? null) : (cur.status ?? null),
    newDetachmentId: newDet,
    newStoreTerminated: det.status === 'terminated',
  })
  return hit ? { detachmentId: newDet, detachmentName: det.name ?? null, endDate: det.end_date ?? null } : null
}

/** A committed revert of an EXIT movement (resigned, dismissed, backout, awol_permanent, deceased) that restores a working status and
 *  names no store: the exit trigger cleared the guard's store, so the undo normally lands with none. */
function isExitUndoWithoutStore(plan: { patch: EmployeePatch | null; kind: 'apply' | 'revert' | null }, movementType: string): boolean {
  return (
    plan.kind === 'revert' &&
    plan.patch !== null &&
    !('detachment_id' in plan.patch) &&
    isPermanentOutStatus(statusForMovement(movementType)) &&
    !isPermanentOutStatus(plan.patch.status)
  )
}

// ---------------------------------------------------------------------------
// Post-commit effects (filer notification, audit log, revalidation)
// ---------------------------------------------------------------------------

function firePostCommitEffects(e: {
  movementId: string
  fromStatus: MovementStatus
  actualTo: MovementStatus
  actorId: string | null
  appliedToStatus: unknown
  duplicateOf: string | null
  /** The closed store the guard was taken off when the admin confirmed "restore without a store"; null otherwise. */
  storeClosedUnassigned: string | null
  revalidate: boolean | undefined
}): void {
  // ── Fire-and-forget filer notification (PR4) ─────────────────────────────
  // Notify the movement's filer (submitted_by) that an admin acted on it.
  // Computed from the ACTUAL resulting status: when a duplicate was detected
  // the row landed in 'needs_review' (system-set, not a notify edge), so no
  // notification fires. Lives here, in the single funnel, so the queue actions,
  // submit.ts AO auto-advance, AND createAOLikeMovement's AO auto-advance are
  // all covered without per-call-site wiring. recipientsForMovementEvent skips
  // admin filers.
  const notifyEvent = movementNotificationEventForEdge(e.fromStatus, e.actualTo)
  if (notifyEvent) {
    void fireFilerMovementNotification(notifyEvent, {
      movementId: e.movementId,
      actorUserId: e.actorId,
    }).catch(() => {})
  }

  // ── Fire-and-forget audit log ─────────────────────────────────────────────
  // Errors here must not fail the user-facing action.
  void logAuditEvent({
    action: AUDIT_ACTIONS.movement.review,
    resourceType: 'guard_movement_report',
    resourceId: e.movementId,
    metadata: {
      from: e.fromStatus,
      to: e.actualTo,
      applied_to_status: e.appliedToStatus,
      duplicate_of: e.duplicateOf,
      ...(e.storeClosedUnassigned ? { store_closed_unassigned: e.storeClosedUnassigned } : {}),
    },
  }).catch(() => {})

  // ── revalidatePath fan-out (skipped when the caller router.refresh()es) ─
  if (e.revalidate !== false) {
    revalidatePath('/dashboard/admin/deployment/guard-movement')
    revalidatePath(`/dashboard/admin/deployment/guard-movement/${e.movementId}`)
    revalidatePath('/dashboard/supervisors-portal/roster')
  }
}
