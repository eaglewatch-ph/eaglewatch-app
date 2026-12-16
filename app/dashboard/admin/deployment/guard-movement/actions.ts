'use server'

import { movementEditErrorText, type MovementEditSubject } from '@/lib/movements/edit-error-text'
import { FORM_TO_COLUMN, TYPED_FORM_FIELDS } from '@/lib/movements/edit-columns'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { DUP_AUTOFLAG_NOTES } from '@/lib/movements/duplicate'
import { fileMovementViaRpc, type FileMovementRpcClient } from '@/lib/movements/file-movement'
import { buildAoQuickFileRow } from '@/lib/movements/ao-quick-file-row'
import { EXIT_SUB_REASON_MOVEMENT_TYPES } from '@/lib/movements/labels'
import { submitMovement } from '@/lib/movements/submit'
import { HELD_CLEAR_HINT } from '@/lib/movements/commit-messages'
import { LICENCE_UNDO_REFUSED_MESSAGE, normalizeLicenceReason, precheckLicencePosting, type LicenceBlocked, type LicenceBlockedState } from '@/lib/movements/licence-gate'
import {
  AUTO_FILED_RESIGNATION_ACTOR_REFUSAL,
  AUTO_FILED_RESIGNATION_LOCKED_REFUSAL,
  SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
  SYSTEM_FILED_IMPORT_NOTES_REFUSAL,
  isAutoFiledResignation,
  isSystemFiledImportReturn,
  keepsResignationSweepNotesPrefix,
  keepsRosterImportNotesPrefix,
  resignationSweepRefusal,
} from '@/lib/movements/system-filed'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import {
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
  COMMIT_REFUSED_MESSAGE,
  BLOCKING_TAG_CHECK_FAILED,
  GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE,
  OUTCOME_UNKNOWN_MESSAGE,
  PRIOR_STATE_READ_FAILED,
  statusForMovement,
  transitionMovement,
  type GuardMovedOnInfo,
  type MovementStatus,
} from '@/lib/movements/status-transitions'
import {
  closedStoreBulkSkipMessage,
  closedStoreMessage,
  restoredWithoutStoreFollowUp,
  type StoreClosedInfo,
} from '@/lib/movements/closed-store'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { loadOpenLoanRows, readGuardStates, toOpenLoan } from '@/lib/movements/open-loans'
import { loanDestination, safeCancelPair, type GuardState, type OpenLoan } from '@/lib/movements/safe-cancel-loan'
import { SAFE_CANCEL_FAILED_MESSAGE, SAFE_CANCEL_REASON, safeCancelClosedStoreMessage, SAFE_CANCEL_STALE_MESSAGE, SAFE_CANCEL_UNKNOWN_MESSAGE } from '@/lib/movements/safe-cancel-messages'
import { NOT_ACTIVE_LOAN_MESSAGE, returnBorrowedViaRpc, STAMPED_NOTICE, type ReturnRpcClient } from '@/lib/movements/return-borrowed'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import {
  isMovementBlockedForTerminalGuard,
  terminalGuardBlockMessage,
} from '@/lib/quick-file/available-types'
import { getAdminAccess, canViewSection, canEditSection, canActOnAutoFiledResignation } from '@/lib/admin-rbac/access'
import { requireAdminSectionEdit, requireSectionEdit } from '@/lib/admin-rbac/require'
import { requireAdmin } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadRehireFlags, type RehireFlag } from '@/lib/awol/rehire-flag'
import { getAssignmentTrainingWarnings } from '@/lib/training/retro-admin'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'
import { phtLocalToIso } from '@/lib/datetime/pht'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import {
  GM_CHUNK,
  gmActionForStatus,
  gmRowEligibility,
  type GmBulkRowResult,
  type GmRow,
} from '@/lib/movements/bulk-eligibility'

const ALL_MOVEMENT_TYPES = [
  'new_guard', 'for_interview', 'for_ojt', 'assignment_order',
  'on_educational_leave', 'on_vacation_leave', 'on_paternity_leave', 'on_maternity_leave',
  'on_201_completion_leave', 'on_training_leave', 'on_emergency_leave', 'on_sick_leave',
  'under_investigation', 'suspended', 'awol_confirmed', 'awol_unverified',
  'on_duty_borrowed',
  'backout', 'resigned', 'deceased', 'dismissed', 'request_back_to_duty',
] as const

// ─────────────────────────────────────────────────────────────────────────────
// Named server actions — all use object-form args, matching the GR golden
// reference at lib/guard-requests/actions.ts.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Acknowledge a pending movement. Runs the full side-effect funnel via
 * `transitionMovement`: NCT block, duplicate detection, employees.status
 * materialization, applied_to_status bookkeeping, audit log. No revalidatePath:
 * the queue callers router.refresh() on success (one render per click).
 */
export async function acknowledgeMovement(
  input: { id: string; note?: string | null; fromStatus?: MovementStatus; licenceOverrideReason?: string },
): Promise<{ ok: true; appliedToStatus: boolean; flaggedAsDuplicate: boolean } | { ok: false; error: string; licenceBlocked?: LicenceBlocked }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Queue/detail UI gates on canEdit — affordance only. This is the actual
  // enforcement: read-only deployment classifications may not transition
  // movements (same pattern as updateReviewerNotes / updateMovementReport).
  const editGate = await requireAdminSectionEdit('deployment', 'acknowledge guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const result = await transitionMovement({
    movementId:  input.id,
    fromStatus:  input.fromStatus ?? 'pending',
    toStatus:    'acknowledged',
    actorId:     user.id,
    actorRole:   'admin',
    reason:      input.note?.trim() ? input.note.trim() : undefined,
    revalidate:  false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason), // a Deployment editor's reason after a licence refusal; SQL decides
  })
  if (!result.ok) return result

  return {
    ok: true,
    appliedToStatus:    result.appliedToStatus,
    flaggedAsDuplicate: result.flaggedAsDuplicate,
  }
}

/**
 * Flag a pending movement with a mandatory reason. The reason is written to
 * `reviewer_notes`. Pass `reason: null` to preserve the existing reviewer
 * notes without overwriting them (the edit-an-existing-flag path, e.g.
 * MovementStatusActions re-flagging with no new note).
 *
 * String callers must pass a non-empty reason; only `null` skips the check.
 */
export async function flagMovement(
  input: { id: string; reason: string | null; fromStatus?: MovementStatus; licenceOverrideReason?: string },
): Promise<{ ok: true; flaggedAsDuplicate: boolean } | { ok: false; error: string; licenceBlocked?: LicenceBlocked }> {
  // Reject empty-string reasons; null is the explicit keep-existing-notes opt-out.
  if (input.reason !== null && input.reason.trim() === '') {
    return { ok: false, error: 'Flag reason is required.' }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  const editGate = await requireAdminSectionEdit('deployment', 'flag guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const result = await transitionMovement({
    movementId: input.id,
    fromStatus: input.fromStatus ?? 'pending',
    toStatus:   'flagged',
    actorId:    user.id,
    actorRole:  'admin',
    reason:     input.reason ?? undefined,
    revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason), // flag applies like acknowledge: a licence refusal's reason, SQL decides
  })
  if (!result.ok) return result

  // a flag of a report with an older twin is parked instead (needs_review, the typed reason NOT stored as a flag): the caller must not say it was flagged
  return { ok: true, flaggedAsDuplicate: result.flaggedAsDuplicate }
}

/** What cancelMovement / resubmitMovement hand the UI. `outcomeUnknown` (a lost reply: the revert MAY have committed) passes through
 *  from transitionMovement. `storeClosed` (nothing changed): the revert would put the guard back on a
 *  store that has since closed; an admin may confirm (`confirmClosedStore: true` on the retry). `followUp` is a warning to toast after
 *  the success toast ("<guard> was restored without a store — reassign them."). */
export type RevertActionResult =
  | { ok: true; revertedToPriorState: boolean; followUp?: string; restoredWithoutStore?: true; restoredStatus?: string; otherFollowUp?: string; leftAsIs?: LeftAsIs }
  | { ok: false; error: string; outcomeUnknown?: true; storeClosed?: StoreClosedInfo; licenceBlocked?: LicenceBlocked; guardMovedOn?: GuardMovedOnInfo }

/** The guard was NOT moved (already where the revert would put them, or the admin cancelled the record only): a terminal success, never the
 *  "prior status was not on file" warning and never a reassign (#1752 A3). `followUp` carries the fixed sentence. */
export type LeftAsIs = { status: string; reason: 'already_there' | 'record_only' }

const CLOSE_ON_DUTY_STALE_MESSAGE = 'This guard is no longer back on duty (or the request changed), so the request was left open. Refresh the page.'
const CLOSE_ON_DUTY_READ_FAILED_MESSAGE = "Couldn't check the guard's status, so the request was left open. Try again."

/**
 * Cancel a movement from any cancellable state (pending, flagged,
 * acknowledged). When cancelling from `acknowledged` with `applied_to_status =
 * true`, `transitionMovement` reverts `employees.status` and
 * `detachment_id` to the prior snapshot (option-b revert).
 */
export async function cancelMovement(
  input: { id: string; fromStatus: MovementStatus; reason?: string; confirmClosedStore?: boolean; licenceOverrideReason?: string; cancelRecordOnly?: { status: string; detachmentId: string | null }; closeIfGuardOnDuty?: true },
): Promise<RevertActionResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  const editGate = await requireAdminSectionEdit('deployment', 'cancel guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  // The queue's "Close request (already on duty)" shortcut: the page's "guard is on duty" reading may be stale, so the guard's
  // CURRENT status is re-read here and the request is left open when it no longer holds (nothing is written).
  let guardCheck: { guardId: string; status: string } | undefined
  if (input.closeIfGuardOnDuty) {
    const { data: row, error: readErr } = await (supabase as any)
      .from('v_guard_movement_queue')
      .select('movement_type, review_status, guard_status, guard_id')
      .eq('id', input.id)
      .maybeSingle()
    if (readErr) {
      console.error('[close-on-duty] re-check read failed, nothing changed', { movementId: input.id, code: 'read_failed' })
      return { ok: false, error: CLOSE_ON_DUTY_READ_FAILED_MESSAGE }
    }
    const stillOnDuty = !!row
      && row.movement_type === 'request_back_to_duty'
      && row.review_status === 'approved_back_to_duty'
      && (EMPLOYEE_ON_DUTY_COUNTED_STATUSES as readonly string[]).includes(row.guard_status ?? '')
    if (!stillOnDuty || typeof row.guard_id !== 'string') return { ok: false, error: CLOSE_ON_DUTY_STALE_MESSAGE }
    guardCheck = { guardId: row.guard_id, status: row.guard_status }
  }

  const result = await transitionMovement({
    movementId: input.id,
    fromStatus: input.fromStatus,
    toStatus:   'cancelled',
    actorId:    user.id,
    actorRole:  'admin',
    reason:     input.reason ?? null,
    revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
    confirmClosedStore: input.confirmClosedStore === true, // the admin's "restore without a store" answer, after a refusal
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason), // a Deployment editor's reason after a licence refusal; SQL decides
    ...(input.cancelRecordOnly ? { cancelRecordOnly: input.cancelRecordOnly } : {}), // the admin's "cancel the record only" answer after a moved-on stop; the funnel validates it
    ...(guardCheck ? { guardCheck } : {}), // the shortcut: the database compares the status just read under the guard's row lock
  })
  // The shortcut's own wording when the database finds the guard moved between the re-read above and the commit (nothing was written).
  if (!result.ok && guardCheck && result.error === GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE) return { ok: false, error: CLOSE_ON_DUTY_STALE_MESSAGE }
  if (!result.ok) return result

  return {
    ok: true,
    revertedToPriorState: result.revertedToPriorState,
    ...(result.followUp ? { followUp: result.followUp } : {}),
    ...(result.restoredWithoutStore ? { restoredWithoutStore: true as const } : {}),
    ...(result.restoredStatus ? { restoredStatus: result.restoredStatus } : {}),
    ...(result.otherFollowUp ? { otherFollowUp: result.otherFollowUp } : {}),
    ...(result.leftAsIs ? { leftAsIs: result.leftAsIs } : {}),
  }
}

/**
 * The texts transitionMovement may hand back for a loan cancel that are ours (fixed copy, no database text). Anything else it
 * returns is not ours to show as-is, so it never
 * reaches the screen: it becomes SAFE_CANCEL_FAILED_MESSAGE (house rule h34); the funnel already logged the SQLSTATE. The funnel itself no longer
 * returns database text (#2014: its row-read failure and an unrecognised rejection code are fixed copy), so this is the cancel's own
 * wording for those and a second line of defence, not the only one.
 * The funnel's own closed-store refusal (`storeClosed` set: the revert would put the guard back at a terminated store) is rebuilt as the
 * safe-cancel's own app-built sentence from the store fields (safeCancelClosedStoreMessage), never the funnel's text: that text offers a
 * "confirm to put the guard back without a store", which this flow must not offer (it would leave the guard borrowed with no store and no
 * way for the older loan to send them home).
 */
function safeCancelErrorText(error: string, movementId: string, storeClosed?: StoreClosedInfo): string {
  if (storeClosed) return safeCancelClosedStoreMessage(storeClosed)
  // Read at call time (not module scope), so a test that stubs part of the funnel module only breaks the cancel path.
  const fixed = [
    COMMIT_REFUSED_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE,
    GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE, PRIOR_STATE_READ_FAILED, SAFE_CANCEL_STALE_MESSAGE,
  ]
  if (fixed.includes(error)) return error
  if (error === 'Movement not found' || error === `Movement ${movementId} is not in borrowed state (concurrent update?)`) return error
  console.error('[safe-cancel] cancel failed, replaced by fixed text', { movementId, code: 'cancel_failed' })
  return SAFE_CANCEL_FAILED_MESSAGE
}

/**
 * The one-click "Cancel this loan" of the two-loans notice (PR 4b, Task 12): cancels the NEWER loan of a two-loan chain so the guard
 * lands exactly in the older loan's state, which then returns normally. Gated exactly like `cancelMovement`. A fresh read and the pure
 * rule (`safeCancelLoanId`) refuse a stale page early with no rpc; the real check is `gm_cancel_loan_safely`, which re-evaluates the
 * rule under the guard's locks in the cancel's own transaction and answers `not_safe` when it no longer holds. Fixed texts only.
 * The cancel puts the guard back at the older loan's store; when that store has since closed the funnel refuses first (nothing written) and
 * the admin gets "reopen the store first" copy. There is NO restore-without-a-store confirm here (never `unassign_if_store_closed`): it would
 * leave the guard borrowed with no store, and the older loan's return could then only stamp, never send the guard home.
 */
export async function cancelLoanSafely(
  input: { movementId: string; licenceOverrideReason?: string },
): Promise<{ ok: true } | { ok: false; error: string; outcomeUnknown?: true; licenceBlocked?: LicenceBlocked }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  const editGate = await requireAdminSectionEdit('deployment', 'cancel guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const movementId = input.movementId
  const stale = (): { ok: false; error: string } => {
    console.error('[safe-cancel] pre-check refused, nothing changed', { movementId, code: 'not_safe' })
    return { ok: false, error: SAFE_CANCEL_STALE_MESSAGE }
  }

  // Fresh read: the loan, the guard's open loans and the guard's state (h12/h18 chunked helpers; h19 every error inspected).
  const { data: loan, error: loanErr } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, guard_id, movement_type, review_status, returned_at')
    .eq('id', movementId)
    .maybeSingle()
  if (loanErr) {
    console.error('[safe-cancel] loan read failed, nothing changed', { movementId, code: 'read_failed' })
    return { ok: false, error: SAFE_CANCEL_STALE_MESSAGE }
  }
  if (!loan || !loan.guard_id || loan.movement_type !== 'on_duty_borrowed' || loan.review_status !== 'borrowed' || loan.returned_at) return stale()

  const loanRows = await loadOpenLoanRows(supabase, [loan.guard_id as string])
  let guardState: GuardState | undefined
  try {
    guardState = (await readGuardStates(supabase, [loan.guard_id as string])).get(loan.guard_id as string)
  } catch {
    console.error('[safe-cancel] guard read failed, nothing changed', { movementId, code: 'read_failed' })
    return { ok: false, error: SAFE_CANCEL_STALE_MESSAGE }
  }
  if (!loanRows) return { ok: false, error: SAFE_CANCEL_STALE_MESSAGE } // loadOpenLoanRows already logged its constant line
  if (!guardState) return stale()
  const loans = loanRows.map(toOpenLoan).filter((l): l is OpenLoan => l !== null)
  const pair = safeCancelPair(guardState, loans)
  if (!pair || pair.x.id !== movementId) return stale()

  const result = await transitionMovement({
    movementId,
    fromStatus: 'borrowed',
    toStatus: 'cancelled',
    actorId: user.id,
    actorRole: 'admin',
    reason: SAFE_CANCEL_REASON,
    revalidate: false, // the caller router.refresh()es
    // The state this loan put the guard in: the database compares it under the guard's lock, together with the rule itself.
    expectedEmployee: { status: 'borrowed', detachmentId: loanDestination(pair.x) },
    commitRpc: 'gm_cancel_loan_safely',
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason),
  })
  if (!result.ok) {
    if (result.outcomeUnknown) return { ok: false, error: SAFE_CANCEL_UNKNOWN_MESSAGE, outcomeUnknown: true }
    // The duty block refused (nothing written): the fixed licence sentence, and for a Deployment editor the box's flag.
    if (result.licenceBlocked || result.error === LICENCE_UNDO_REFUSED_MESSAGE) {
      return { ok: false, error: result.error, ...(result.licenceBlocked ? { licenceBlocked: result.licenceBlocked } : {}) }
    }
    return { ok: false, error: safeCancelErrorText(result.error, movementId, result.storeClosed) }
  }
  return { ok: true }
}

/**
 * Move a flagged OR acknowledged movement back to pending.
 *
 * - From flagged: supervisor/admin corrects the flag reason and re-queues
 *   for review. Reviewer notes are preserved (Q2 decision).
 * - From acknowledged: admin clicked "Acknowledge" by mistake and wants to
 *   undo it. transitionMovement reverts employees.status (and detachment_id
 *   for assignment_order) back to the snapshot taken at acknowledgment time
 *   and clears reviewer_id / reviewed_at / applied_to_status / prior_*.
 *
 * Caller must supply `fromStatus` so the funnel knows which path to take.
 * If omitted we read it from the DB — convenient for clients that only
 * know the row id.
 */
export async function resubmitMovement(
  input: { id: string; fromStatus?: MovementStatus; reason?: string; confirmClosedStore?: boolean; licenceOverrideReason?: string; cancelRecordOnly?: { status: string; detachmentId: string | null } },
): Promise<RevertActionResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  const editGate = await requireAdminSectionEdit('deployment', 'resubmit guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  let from = input.fromStatus
  if (!from) {
    const { data } = await (supabase as any)
      .from('guard_movement_reports')
      .select('review_status')
      .eq('id', input.id)
      .maybeSingle()
    from = (data?.review_status as MovementStatus | undefined) ?? 'flagged'
  }

  const result = await transitionMovement({
    movementId: input.id,
    fromStatus: from,
    toStatus:   'pending',
    actorId:    user.id,
    actorRole:  'admin',
    // Optional note — the funnel records it on the transition-audit row only
    // (reviewer_notes is preserved on the →pending path by design).
    reason:     input.reason?.trim() ? input.reason.trim() : undefined,
    revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
    confirmClosedStore: input.confirmClosedStore === true,
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason),
    // Forwarded for symmetry with cancel / withdraw: back-to-pending is never record-only eligible, so the funnel REFUSES it (no UI offers it).
    ...(input.cancelRecordOnly ? { cancelRecordOnly: input.cancelRecordOnly } : {}),
  })
  if (!result.ok) return result

  return {
    ok: true,
    revertedToPriorState: result.revertedToPriorState,
    ...(result.followUp ? { followUp: result.followUp } : {}),
    ...(result.restoredWithoutStore ? { restoredWithoutStore: true as const } : {}),
    ...(result.restoredStatus ? { restoredStatus: result.restoredStatus } : {}),
    ...(result.otherFollowUp ? { otherFollowUp: result.otherFollowUp } : {}),
    ...(result.leftAsIs ? { leftAsIs: result.leftAsIs } : {}),
  }
}

/**
 * Confirm a supervisor-filed On Duty – Borrowed loan (pending → borrowed).
 * The funnel applies the loan: employees.status → 'borrowed', detachment_id →
 * the borrowing detachment, with the home detachment snapshotted into
 * prior_detachment_id for the return / cancel revert. transitionMovement's
 * Spec B2 gate rejects any other movement type, so this can't be misused to
 * "borrow" a sick-leave row.
 */
export async function confirmBorrowedMovement(
  input: { id: string; fromStatus?: MovementStatus; licenceOverrideReason?: string },
): Promise<{ ok: true; flaggedAsDuplicate: boolean } | { ok: false; error: string; licenceBlocked?: LicenceBlocked }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  const editGate = await requireAdminSectionEdit('deployment', 'confirm borrowed-guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const result = await transitionMovement({
    movementId: input.id,
    fromStatus: input.fromStatus ?? 'pending',
    toStatus:   'borrowed',
    actorId:    user.id,
    actorRole:  'admin',
    revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason), // pending → borrowed posts the guard: a licence refusal's reason, SQL decides
  })
  if (!result.ok) return result

  return { ok: true, flaggedAsDuplicate: result.flaggedAsDuplicate } // parked behind an older twin: nothing was applied
}

/**
 * Approve a Request-Back-to-Duty's return (pending|flagged → approved_back_to_duty).
 * The funnel snapshots the parent leave into `prior_status` for the "↩ was …"
 * chip and does NOT flip `employees.status` — the guard stays out until the
 * Assignment Order is filed (which advances the RBTD to back_to_duty). Undo via
 * resubmitMovement (→ pending) or cancel via cancelMovement.
 */
export async function approveBackToDutyMovement(
  input: { id: string; fromStatus: MovementStatus; note?: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  const editGate = await requireAdminSectionEdit('deployment', 'approve back-to-duty movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const result = await transitionMovement({
    movementId: input.id,
    fromStatus: input.fromStatus,
    toStatus:   'approved_back_to_duty',
    actorId:    user.id,
    actorRole:  'admin',
    // Discipline-case RBTDs require a written note for the audit trail; it lands
    // in reviewer_notes via the approved_back_to_duty branch of transitionMovement.
    reason:     input.note?.trim() ? input.note.trim() : undefined,
    revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
  })
  if (!result.ok) return result

  return { ok: true }
}

/**
 * Withdraw a pending or flagged movement. Admin-only: the database never lets a
 * non-admin (the filer included) change the row's status, so a non-admin is
 * refused up front. Acknowledged movements cannot be withdrawn — use
 * Cancel for that revert path (it also reverts employees.status).
 *
 * A non-empty reason is required for the audit trail.
 */
export async function withdrawMovement(
  input: { id: string; reason: string; confirmClosedStore?: boolean; licenceOverrideReason?: string; cancelRecordOnly?: { status: string; detachmentId: string | null } },
): Promise<{ ok: true; followUp?: string; restoredWithoutStore?: true; restoredStatus?: string; otherFollowUp?: string; leftAsIs?: LeftAsIs } | { ok: false; error: string; outcomeUnknown?: true; storeClosed?: StoreClosedInfo; licenceBlocked?: LicenceBlocked; guardMovedOn?: GuardMovedOnInfo }> {
  if (!input.reason || input.reason.trim().length === 0) {
    return { ok: false, error: 'Withdrawal reason is required.' }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Admin-only and classification-gated in one call, like acknowledge / flag / cancel / resubmit; a failed profile read gets the retry sentence.
  const editGate = await requireAdminSectionEdit('deployment', 'withdraw a movement')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  // Fetch the current status to gate the transition.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row } = await (supabase as any)
    .from('guard_movement_reports')
    .select('review_status')
    .eq('id', input.id)
    .maybeSingle()
  if (!row) return { ok: false, error: 'Movement not found' }

  if (row.review_status === 'acknowledged') {
    return {
      ok: false,
      error:
        'Acknowledged movements cannot be withdrawn — the guard status has already been applied. Use Cancel instead (which also reverts the guard status).',
    }
  }
  if (row.review_status === 'cancelled' || row.review_status === 'withdrawn') {
    return { ok: false, error: `Already ${row.review_status}.` }
  }

  const fromStatus = row.review_status as 'pending' | 'flagged'
  const result = await transitionMovement({
    movementId: input.id,
    fromStatus,
    toStatus:   'withdrawn',
    actorId:    user.id,
    actorRole:  'admin',
    reason:     input.reason.trim(),
    revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
    confirmClosedStore: input.confirmClosedStore === true,
    licenceOverrideReason: normalizeLicenceReason(input.licenceOverrideReason),
    ...(input.cancelRecordOnly ? { cancelRecordOnly: input.cancelRecordOnly } : {}),
  })
  if (!result.ok) return result

  return {
    ok: true,
    ...(result.followUp ? { followUp: result.followUp } : {}),
    ...(result.restoredWithoutStore ? { restoredWithoutStore: true as const } : {}),
    ...(result.restoredStatus ? { restoredStatus: result.restoredStatus } : {}),
    ...(result.otherFollowUp ? { otherFollowUp: result.otherFollowUp } : {}),
    ...(result.leftAsIs ? { leftAsIs: result.leftAsIs } : {}),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Bulk transition
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Transition a batch of movements to a target status. Iterates serially
 * (not Promise.all) to avoid concurrent-update collisions when two rows
 * would be acknowledged and one turns out to be a duplicate. Matches the
 * pattern of bulkTransitionRequests in ../guard-request/actions.ts.
 *
 * One chunked read gives every row's status, kind and discipline flag; each row
 * is then checked with the SAME eligibility function the select-all resolver
 * uses (`gmRowEligibility`), so what the dialog promised is what runs. If that
 * read fails NOTHING is written: the discipline gate cannot be proven, and a
 * missing discipline flag must never read as "not a discipline case".
 *
 * Returns per-id results so the UI can show "5 of 8 succeeded; 3 failed." A row's
 * `outcomeUnknown` / `flaggedAsDuplicate` / `followUp` flags come
 * straight from the transition funnel (see MovementTransitionResult); an
 * `outcomeUnknown` row's message is already the funnel's fixed copy, never raw
 * error text.
 */
export async function bulkTransitionMovements(input: {
  ids: string[]
  toStatus: MovementStatus
  fromStatus?: MovementStatus
  reason?: string
}): Promise<
  | { ok: true; results: GmBulkRowResult[] }
  | { ok: false; error: string }
> {
  // Guard: flagging requires a non-empty reason.
  if (input.toStatus === 'flagged') {
    if (!input.reason || input.reason.trim() === '') {
      return { ok: false, error: 'Bulk flag requires a non-empty reason.' }
    }
  }

  const ids = Array.from(new Set(input.ids.filter(Boolean)))
  if (ids.length === 0) return { ok: false, error: 'No movements selected.' }

  const action = gmActionForStatus(input.toStatus)
  if (!action) return { ok: false, error: 'Unsupported bulk transition.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Enforcement for read-only deployment classifications (UI is affordance-only).
  // One gate up front covers every row in the batch.
  const editGate = await requireAdminSectionEdit('deployment', 'bulk-transition guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  // Bounded work per call: the client sends GM_CHUNK-sized batches.
  if (ids.length > GM_CHUNK * 2) return { ok: false, error: 'Too many rows in one request.' }

  // ONE chunked read of every row's current status, kind and discipline flag.
  // selectAllInChunks throws on any chunk error, so a failed read returns here,
  // BEFORE the loop: zero writes. (This read used to ignore `.error` and treat a
  // failed discipline read as "no discipline cases".)
  let found: GmRow[]
  try {
    found = await selectAllInChunks<GmRow>(ids, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('guard_movement_reports')
        .select('id, review_status, movement_type, rbtd_is_discipline_case, submitted_by, notes')
        .in('id', chunk),
    )
  } catch (e) {
    console.error('[bulk-transition] status read failed', { error: e })
    return { ok: false, error: 'Could not read the movements. Nothing was changed.' }
  }
  const byId = new Map(found.map((r) => [r.id, r]))

  const results: GmBulkRowResult[] = []

  for (const id of ids) {
    const row = byId.get(id)
    if (!row) {
      results.push({ id, ok: false, error: 'Movement not found' })
      continue
    }
    const elig = gmRowEligibility(action, row)
    if (!elig.ok) {
      results.push({ id, ok: false, skipped: true, error: elig.reason })
      continue
    }
    const r = await transitionMovement({
      movementId: id,
      // A caller-supplied fromStatus wins (the optimistic lock then rejects a row
      // that is no longer in it); otherwise the row's own current status.
      fromStatus: input.fromStatus ?? elig.fromStatus,
      toStatus:   input.toStatus,
      actorId:    user.id,
      actorRole:  'admin',
      reason:     input.reason ?? null,
      revalidate: false, // caller router.refresh()es — see MovementTransitionArgs.revalidate
      fromBatch: true, // a moved-on guard is reported per row, never offered "cancel the record only"
    })
    if (r.ok) {
      results.push({
        id,
        ok: true,
        ...(r.flaggedAsDuplicate ? { flaggedAsDuplicate: true as const } : {}),
        ...(r.followUp ? { followUp: r.followUp } : {}),
      })
    } else if (r.storeClosed) {
      // The closed-store guard refused. A bulk run never forwards the confirm (restoring a guard without a store is a per-guard
      // decision), so the row is a skip pointing at its own menu; nothing was changed and the rest of the batch carries on.
      results.push({ id, ok: false, skipped: true, storeClosed: true, error: closedStoreBulkSkipMessage(r.storeClosed) })
    } else {
      results.push({
        id,
        ok: false,
        error: r.error,
        ...(r.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
      })
    }
  }

  return { ok: true, results }
}

// ─────────────────────────────────────────────────────────────────────────────
// Typed-form edit — UPDATE a movement row from a typed form's FormData
// payload (same field names the create path uses, just dispatched to UPDATE
// instead of INSERT). Currently wired up for on_sick_leave; other movement
// types fall back to the basic field set and ignore unknown form keys.
//
// Does NOT touch review_status, reviewer_id, reviewed_at, applied_to_status,
// or any state-machine columns — those are the review section's concern.
// ─────────────────────────────────────────────────────────────────────────────


// Columns that need JSON.parse before writing (stored as JSONB).
const JSONB_COLUMNS = new Set(['recalled_guard_data', 'extended_guard_data'])

// Columns that should write `null` when the form value is empty.
const NULLABLE_TEXT_COLUMNS = new Set([
  'expected_return', 'notes', 'reviewer_notes', 'shift',
  // Terminal exits — clearing the select writes NULL ("not captured"), and
  // the episode-sync trigger propagates the clear too.
  'exit_sub_reason',
  // Sick Leave
  'sl_time_texted_supv', 'sl_time_called_supv', 'sl_called_at',
  'sl_called_by', 'sl_answered_by', 'sl_sakit',
  'sl_planned_medicine', 'sl_used_medicine',
  'sl_duty_count_before_leave', 'sl_kailangan', 'sl_evidence',
  'sl_attachment_url',
  // Emergency Leave
  'el_time_texted_supv', 'el_time_called_supv', 'el_called_at',
  'el_called_by', 'el_answered_by', 'el_emergency',
  'el_planned_medicine', 'el_used_medicine',
  'el_duty_count_before_leave', 'el_kailangan', 'el_evidence',
  'el_attachment_url',
  // Vacation Leave
  'vl_location_during_leave', 'vl_proof_ticket_url',
  // Paternity / Maternity Leave
  'pl_marriage_cert_url', 'ml_birth_cert_url',
  // Training Leave
  'tl_course_type', 'tl_training_school', 'tl_attachment_url',
  // AWOL Verified
  'awol_attachment_url',
  // Under Investigation
  'ui_deviation', 'ui_recommended_return_date',
  'ui_explanation_url', 'ui_ias_url', 'ui_others_url',
  // Suspension
  'susp_deviation',
  // On Duty Borrowed
  'borrowed_to_detachment_id',
  // Request Back to Duty
  'rbtd_leave_type', 'rbtd_leave_start', 'rbtd_leave_end', 'rbtd_leave_reason',
  'rbtd_duty_count_before_leave',
  'rbtd_time_texted_supv', 'rbtd_time_called_supv',
  'rbtd_proof_presented', 'rbtd_violation', 'rbtd_recommendation',
  'rbtd_attachment_url',
  'rbtd_texted_person_name', 'rbtd_texted_attachment_url',
  'rbtd_called_person_name', 'rbtd_called_attachment_url',
  'rbtd_proof_attachment_url',
  // Shared leave-screening criteria (SL/EL/Pat/Mat + RBTD carry-over)
  'scr_texted_at', 'scr_texted_person', 'scr_texted_attachment_url',
  'scr_called_at', 'scr_called_person', 'scr_called_attachment_url',
  'scr_proof_attachment_url',
  // Assignment Order / For Interview / For OJT
  'ao_report_time', 'ao_shift',
  'ao_firearm_kind', 'ao_firearm_make_cal', 'ao_firearm_serial', 'ao_firearm_lic_validity',
])

const NULLABLE_INT_COLUMNS = new Set([
  'sl_count_3mo',
  'el_count_3mo',
  'rbtd_sl_el_count_30d', 'rbtd_third_day_update_count',
])

// Columns with a boolean value (stored as boolean, not text). The form sends
// '1' / '0' or 'true' / 'false' which we convert before writing to the DB.
const BOOLEAN_COLUMNS = new Set([
  'susp_return_after',
  // Desirable? on resignations / May re-apply? on dismissals. The edit panel
  // always sends '1'/'0', so a save coerces a legacy NULL to a real answer —
  // by design.
  'desirable',
  'may_reapply',
  // Policy-screening criteria toggles.
  'rbtd_texted_supv', 'rbtd_called_supv', 'rbtd_proof_presented_bool',
  'scr_texted_supv', 'scr_called_supv', 'scr_proof_presented',
])

// timestamptz columns fed by an <input type="datetime-local">. These must be
// PHT-anchored on the way in — see the PHT_TIMESTAMP_COLUMNS branch below.
// `ao_report_time` is NOT here: it is a bare `time` column paired with
// `effective_date`, a different (unaffected) shape.
// `rbtd_return_to_office_at` has no FORM_TO_COLUMN entry today, so its branch
// is currently unreachable — listed anyway so wiring it up later can't silently
// reintroduce the bug.
const PHT_TIMESTAMP_COLUMNS = new Set([
  'scr_texted_at', 'scr_called_at',
  'rbtd_time_texted_supv', 'rbtd_time_called_supv',
  'rbtd_return_to_office_at',
])

// A refused or lost edit write (house rules h34 / h14): fixed copy chosen from the error's code and constraint (lib/movements/edit-error-text.ts),
// never the database text; `uncertain` when the write may have committed (the client repaints once). The log is a constant message plus the
// movement id and the SQLSTATE only.
function editFailed(
  movementId: string,
  error: { code?: unknown; message?: unknown; details?: unknown },
  status: number | undefined,
  subject: MovementEditSubject = 'changes',
): { ok: false; error: string; uncertain?: true } {
  console.error('[movements] edit failed', { movementId, code: typeof error.code === 'string' ? error.code : undefined })
  // The auto-filed Resignation's row guard raises `<key>: <text>`: its fixed text, never the database's.
  const sweep = resignationSweepRefusal(error)
  if (sweep) return { ok: false, error: sweep }
  return { ok: false, ...movementEditErrorText(error, status, subject) }
}

const EXIT_REASON_DROPPED_NOTICE = 'The exit reason was not saved because this movement was cancelled in the meantime. Anything else you changed was saved.'

/** The one write path of the three edit actions (#2900): gm_edit_movement takes the row's locks, checks the caller's Deployment-edit right and the
 *  positive column allowlist, and stamps edited_by / updated_at itself, so the patch holds only the edited columns. */
async function editMovementViaRpc(
  supabase: Awaited<ReturnType<typeof createClient>>,
  id: string,
  patch: Record<string, unknown>,
): Promise<{ error: { code?: unknown; message?: unknown; details?: unknown } | null; status: number | undefined; changed: string[]; dropped: string[] }> {
  const { data, error, status } = await (supabase as any).rpc('gm_edit_movement', { p_id: id, p_patch: patch })
  // The columns the function really wrote: it drops a key it refuses to change on a void row, so the audit takes its reply, not the keys sent.
  const body = data && typeof data === 'object' ? (data as { changed?: unknown; dropped?: unknown }) : undefined
  const changed = Array.isArray(body?.changed) ? body.changed.filter((k): k is string => typeof k === 'string') : Object.keys(patch)
  const dropped = Array.isArray(body?.dropped) ? body.dropped.filter((k): k is string => typeof k === 'string') : []
  return { error: error ?? null, status, changed, dropped }
}

/** An edit of a Resignation the nightly run filed (#2607) is for Discipline / Deployment staff only (the database refuses everyone else):
 *  the actor's refusal comes BEFORE any write, so an HR or medical admin never reaches the database. null = not such a row, or the viewer may act. */
async function autoFiledResignationActorRefusal(row: { submitted_by?: string | null; notes?: string | null; movement_type?: string | null } | null | undefined): Promise<string | null> {
  if (!row || !isAutoFiledResignation(row)) return null
  return canActOnAutoFiledResignation(await getAdminAccess()) ? null : AUTO_FILED_RESIGNATION_ACTOR_REFUSAL
}

export async function updateMovementTypedFields(formData: FormData): Promise<{ ok: boolean; error?: string; uncertain?: true }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // AdminEditPanel's render gate on the detail page is affordance-only —
  // this is the enforcement: read-only deployment classifications may not
  // edit movement fields.
  const editGate = await requireAdminSectionEdit('deployment', 'edit guard movement details')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const id = String(formData.get('id') ?? formData.get('editingId') ?? '')
  if (!id) return { ok: false, error: 'Missing id' }

  // Read the row's movement_type — we trust the DB over any form-supplied
  // value so an admin can't edit-mode-switch to a different type without
  // going through the proper status-machine path.
  const { data: row } = await (supabase as any)
    .from('guard_movement_reports')
    .select('movement_type, review_status, detachment_id, submitted_by, notes')
    .eq('id', id)
    .maybeSingle()
  if (!row) return { ok: false, error: 'Movement not found' }
  const movementType = String(row.movement_type)

  // A return the roster import filed keeps its guarded columns; the typed form re-sends the
  // detachment, so only a CHANGED one is refused (notes / dates / AO fields stay editable).
  if (
    isSystemFiledImportReturn(row) &&
    formData.has('detachmentId') &&
    (String(formData.get('detachmentId') ?? '') || null) !== (row.detachment_id ?? null)
  ) {
    return { ok: false, error: SYSTEM_FILED_IMPORT_RETURN_REFUSAL }
  }
  // Notes stay editable, but never without the roster-import marker at the start (it is what identifies the row).
  if (
    isSystemFiledImportReturn(row) &&
    formData.has('notes') &&
    !keepsRosterImportNotesPrefix(String(formData.get('notes') ?? ''))
  ) {
    return { ok: false, error: SYSTEM_FILED_IMPORT_NOTES_REFUSAL }
  }

  // A Resignation the nightly run filed: staff only; its notes keep the run's marker (the type and guard never change here).
  const typedActorRefusal = await autoFiledResignationActorRefusal(row)
  if (typedActorRefusal) return { ok: false, error: typedActorRefusal }
  if (isAutoFiledResignation(row) && formData.has('notes') && !keepsResignationSweepNotesPrefix(String(formData.get('notes') ?? ''))) {
    return { ok: false, error: AUTO_FILED_RESIGNATION_LOCKED_REFUSAL }
  }

  const allowedFields = TYPED_FORM_FIELDS[movementType] ?? null
  if (!allowedFields) {
    return { ok: false, error: `Typed-form edit not supported for movement type "${movementType}"` }
  }

  // Exit sub-reason on a VOID row: the movement never counts, and the sync
  // trigger would still propagate the edit onto whatever episode it once
  // closed. The AdminEditPanel disable is affordance-only — this is the
  // enforcement. For awol_confirmed (whose typed form legitimately edits
  // notes/attachments on any status) the fields go to the database function,
  // which drops a changed exit reason on a void row and reports it (an
  // unchanged re-sent one passes), so the editor is told whichever way the
  // timing falls; the exit-only editors (resigned/dismissed/backout/
  // awol_permanent) have nothing else to save, so the call is rejected outright.
  if (
    EXIT_SUB_REASON_MOVEMENT_TYPES.has(movementType) &&
    movementType !== 'awol_confirmed' &&
    (row.review_status === 'withdrawn' || row.review_status === 'cancelled') &&
    (formData.has('exitSubReason') || formData.has('desirable') || formData.has('mayReapply'))
  ) {
    return { ok: false, error: 'This movement is void — its exit sub-reason can no longer be edited.' }
  }

  // The patch carries only the form's columns: the database function stamps edited_by / updated_at itself.
  const update: Record<string, unknown> = {}

  for (const key of allowedFields) {
    if (!formData.has(key)) continue
    const raw = formData.get(key)
    const col = FORM_TO_COLUMN[key]
    if (!col) continue
    const val = raw == null ? '' : String(raw)

    if (JSONB_COLUMNS.has(col)) {
      try {
        update[col] = val ? JSON.parse(val) : null
      } catch {
        return { ok: false, error: `Invalid JSON for ${key}` }
      }
    } else if (BOOLEAN_COLUMNS.has(col)) {
      // Form sends '1' / '0' for boolean columns.
      update[col] = val === '1' || val === 'true' ? true : val === '0' || val === 'false' ? false : null
    } else if (NULLABLE_INT_COLUMNS.has(col)) {
      update[col] = val === '' ? null : Number(val)
    } else if (PHT_TIMESTAMP_COLUMNS.has(col)) {
      // datetime-local field → timestamptz. Anchor the typed PHT wall-clock to
      // +08:00; an unlabelled value would land as UTC, i.e. 8h late. Mirrors
      // getPhtTimestamp in lib/movements/payload.ts — this edit path builds its
      // update straight from FORM_TO_COLUMN and never goes through the payload
      // builder, so the conversion has to exist in both places.
      update[col] = phtLocalToIso(val)
    } else if (NULLABLE_TEXT_COLUMNS.has(col)) {
      update[col] = val === '' ? null : val
    } else {
      // Required columns (detachment_id, effective_date) — server-side
      // validation handled by the column's own NOT NULL constraint.
      update[col] = val
    }
  }

  const { error, status, changed, dropped } = await editMovementViaRpc(supabase, id, update)
  if (error) return editFailed(id, error, status)

  void logAuditEvent({
    action: AUDIT_ACTIONS.movement.update,
    resourceType: 'guard_movement_report',
    resourceId: id,
    metadata: { changed },
  }).catch(() => {})

  // The function dropped a key (the row was cancelled between the read above and its lock): the editor must not read that as saved.
  // Anything else in the patch did land, so the result is flagged uncertain and the panel repaints once.
  if (dropped.length > 0) return { ok: false, uncertain: true, error: EXIT_REASON_DROPPED_NOTICE }

  // no revalidatePath — AdminEditPanel repaints through the safe refresh (one render per click).
  return { ok: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// Non-status-machine actions — unchanged from original
// ─────────────────────────────────────────────────────────────────────────────

export async function updateMovementReport(formData: FormData): Promise<{ ok: boolean; error?: string; uncertain?: true }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // AdminEditPanel's render gate on the detail page is affordance-only —
  // this is the enforcement: read-only deployment classifications may not
  // edit movement fields (incl. reviewer_notes).
  const editGate = await requireAdminSectionEdit('deployment', 'edit guard movement details')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const id              = String(formData.get('id') ?? '')
  const movementType    = String(formData.get('movement_type') ?? '')
  const detachmentId    = String(formData.get('detachment_id') ?? '')
  const effectiveDate   = String(formData.get('effective_date') ?? '')
  const expectedReturn  = String(formData.get('expected_return') ?? '')
  const notes           = String(formData.get('notes') ?? '')
  const reviewerNotes   = String(formData.get('reviewer_notes') ?? '')

  if (!id) return { ok: false, error: 'Missing id' }
  if (!(ALL_MOVEMENT_TYPES as readonly string[]).includes(movementType)) {
    return { ok: false, error: 'Invalid movement type.' }
  }
  if (!effectiveDate) return { ok: false, error: 'Effective date is required.' }

  // A return the roster import filed keeps its guarded columns (type, detachment; the database
  // trigger refuses the rest for every session role). The form re-sends the current values, so
  // only a CHANGED one is refused: notes, effective date, expected return and reviewer notes
  // stay editable (re-dating makes the return an exact, dated movement).
  const { data: current } = await (supabase as any)
    .from('guard_movement_reports')
    .select('movement_type, detachment_id, submitted_by, notes')
    .eq('id', id)
    .maybeSingle()
  if (
    current &&
    isSystemFiledImportReturn(current) &&
    (movementType !== current.movement_type || (detachmentId || null) !== (current.detachment_id ?? null))
  ) {
    return { ok: false, error: SYSTEM_FILED_IMPORT_RETURN_REFUSAL }
  }
  // Notes stay editable, but never without the roster-import marker at the start (it is what identifies the row).
  if (current && isSystemFiledImportReturn(current) && !keepsRosterImportNotesPrefix(notes)) {
    return { ok: false, error: SYSTEM_FILED_IMPORT_NOTES_REFUSAL }
  }

  // A Resignation the nightly run filed: staff only; the type is fixed and the notes keep the run's marker.
  const editActorRefusal = await autoFiledResignationActorRefusal(current)
  if (editActorRefusal) return { ok: false, error: editActorRefusal }
  if (current && isAutoFiledResignation(current) && (movementType !== current.movement_type || !keepsResignationSweepNotesPrefix(notes))) {
    return { ok: false, error: AUTO_FILED_RESIGNATION_LOCKED_REFUSAL }
  }

  const update: Record<string, unknown> = {
    movement_type:   movementType,
    detachment_id:   detachmentId || null,
    effective_date:  effectiveDate,
    expected_return: expectedReturn || null,
    notes:           notes || null,
    reviewer_notes:  reviewerNotes || null,
  }

  // Retyping an exit movement to a non-exit type must drop its sub-reason,
  // or the DB CHECK (sub-reason gated to the four exit types) rejects the
  // whole update with a raw constraint error.
  if (!EXIT_SUB_REASON_MOVEMENT_TYPES.has(movementType)) {
    update.exit_sub_reason = null
  }
  // Same for the Desirable? flag, which is CHECK-gated to resignations only,
  // and the May re-apply? flag, CHECK-gated to dismissals.
  if (movementType !== 'resigned') {
    update.desirable = null
  }
  if (movementType !== 'dismissed') {
    update.may_reapply = null
  }

  const { error, status, changed } = await editMovementViaRpc(supabase, id, update)
  if (error) return editFailed(id, error, status)

  void logAuditEvent({
    action: AUDIT_ACTIONS.movement.update,
    resourceType: 'guard_movement_report',
    resourceId: id,
    metadata: { changed },
  }).catch(() => {})

  // no revalidatePath — AdminEditPanel repaints through the safe refresh after every outcome of the
  // click once this has committed (one render per click).
  return { ok: true }
}

export async function updateReviewerNotes(id: string, notes: string): Promise<{ ok: boolean; error?: string; uncertain?: true }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // The RemarksCell UI gates on canEdit (Queue/Tracker/Records/Borrowed) —
  // affordance only. This is the actual enforcement: read-only deployment
  // classifications may not write reviewer_notes.
  const editGate = await requireAdminSectionEdit('deployment', 'edit reviewer notes on guard movements')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  // A Resignation the nightly run filed takes remarks from Discipline / Deployment staff only.
  const { data: remarksRow } = await (supabase as any)
    .from('guard_movement_reports')
    .select('movement_type, submitted_by, notes')
    .eq('id', id)
    .maybeSingle()
  const remarksActorRefusal = await autoFiledResignationActorRefusal(remarksRow)
  if (remarksActorRefusal) return { ok: false, error: remarksActorRefusal }

  const { error, status } = await editMovementViaRpc(supabase, id, { reviewer_notes: notes || null })
  if (error) return editFailed(id, error, status, 'remarks')

  revalidatePath('/dashboard/admin/deployment/guard-movement')
  return { ok: true }
}

// AO-like movement types share the printable order form (report time, shift,
// sounded-off, SIC, control number). Adding a new entry here automatically
// extends the modal and the print page.
const AO_LIKE_TYPES = new Set(['assignment_order', 'for_interview', 'for_ojt'])

export async function createAOLikeMovement(
  formData: FormData,
): Promise<{ ok: true; id: string; licenceWarning?: { state: LicenceBlockedState; date: string | null } } | { ok: false; error: string; licenceBlocked?: Pick<LicenceBlocked, 'state' | 'date' | 'canOverride'> }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Admin-only: the printable AO-style flow (assignment_order / for_interview /
  // for_ojt) is a deployment action. requireSectionEdit('deployment') is
  // permissive for supervisors (it only restricts classification-scoped
  // admins), so gate on the actual admin role here — and RETURN the error
  // (not throw) to honor this action's discriminated-result contract.
  const { data: aoProfile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle()
  if (!isAdminRole(activeRolesOf(aoProfile))) {
    return { ok: false, error: 'Only admins can issue Assignment Orders.' }
  }
  // …and the complementary axis: an admin whose deployment classification is
  // read-only may not issue AOs either.
  const editGate = await requireSectionEdit('deployment')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  // Rate limit: 300/hr per admin, the SAME bucket submitMovement uses. This
  // action is the second, independent write path into guard_movement_reports
  // (see the note further down about deliberately bypassing submitMovement), so
  // without this gate the AO-issuance form — the highest-volume movement write
  // an admin performs — was the one movement path with no cap at all, while its
  // sibling adminSubmitMovement was capped. Sharing the bucket is intentional:
  // the limit should be on "movements this admin filed", not on which of the two
  // code paths filed them.
  const limit = await gate('movement_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'movement_submit').message }

  const guardId        = String(formData.get('guardId') ?? '')
  const detachmentId   = String(formData.get('detachmentId') ?? '')
  const movementType   = String(formData.get('movementType') ?? 'assignment_order')
  const reportDate     = String(formData.get('reportDate') ?? '')
  const reportTime     = String(formData.get('reportTime') ?? '')
  const shift          = String(formData.get('shift') ?? '')
  const soundedOff     = String(formData.get('soundedOff') ?? '0') === '1'
  const soundedOffAt   = String(formData.get('soundedOffAt') ?? '')
  const sicId          = String(formData.get('sicId') ?? '')
  const remarks        = String(formData.get('remarks') ?? '')
  const aoFirearmKind        = (String(formData.get('aoFirearmKind') ?? '')).trim() || null
  const aoFirearmMakeCal     = (String(formData.get('aoFirearmMakeCal') ?? '')).trim() || null
  const aoFirearmSerial      = (String(formData.get('aoFirearmSerial') ?? '')).trim() || null
  const aoFirearmLicValidity = (String(formData.get('aoFirearmLicValidity') ?? '')).trim() || null

  if (!AO_LIKE_TYPES.has(movementType)) {
    return { ok: false, error: 'Invalid movement type for AO-style form.' }
  }
  if (!guardId || !detachmentId || !reportDate || !reportTime) {
    return { ok: false, error: 'Guard, detachment, report date, and report time are required.' }
  }
  if (shift !== 'DS' && shift !== 'NS') {
    return { ok: false, error: 'Invalid shift.' }
  }
  if (soundedOff && !soundedOffAt) {
    return { ok: false, error: 'Sounded-off date/time required when the checkbox is on.' }
  }
  // The panel posts a bare PHT wall-clock ("YYYY-MM-DDTHH:mm:ss"). Anchor it to
  // +08:00 — an unlabelled value lands in the timestamptz column as UTC, i.e.
  // 8h late (every existing row typed 06:00 displays as 2 PM). Idempotent.
  const soundedOffAtIso = phtLocalToIso(soundedOffAt)
  if (soundedOff && !soundedOffAtIso) {
    return { ok: false, error: 'Sounded-off date/time is not a valid date and time.' }
  }

  // Block assignment-order issuance when the guard has unresolved blocking
  // non-conforming tag(s). for_interview / for_ojt are not blocked.
  if (movementType === 'assignment_order') {
    // Service-role client — has_blocking_tag lost its `authenticated` grant; the
    // inline isAdminRole() check above is the authorization for this action.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: blockData, error: blockErr } = await (createAdminClient() as any).rpc('has_blocking_tag', {
      p_employee_id: guardId,
    })
    if (blockErr) {
      // Never the database text (h34 / h14): fixed copy, a constant message and the code only.
      console.error('[movements] blocking-tag check failed', { guardId, code: blockErr.code })
      return { ok: false, error: BLOCKING_TAG_CHECK_FAILED }
    }
    if (blockData === true) {
      return { ok: false, error: 'Cannot issue Assignment Order: this guard has unresolved blocking non-conforming tag(s). Resolve the tag first.' }
    }
  }

  // Terminal-status pre-check — the same rule submitMovement enforces
  // (lib/quick-file/available-types), applied here because this AO-style flow
  // is a SECOND write path that bypasses submitMovement entirely; the admin
  // Assignment Order form routes through it, so without this the block would
  // miss the most common AO surface. `assignment_order` is blocked against a
  // permanently-out record (re-enrol the returning guard as a NEW guard with a
  // NEW guard code first, then file the AO on that record); for_interview /
  // for_ojt ARE the re-enrolment step and pass unaffected.
  const { data: empNow } = await (supabase as any)
    .from('employees').select('status').eq('id', guardId).maybeSingle()
  const guardStatus: string | null = empNow?.status ?? null
  if (isMovementBlockedForTerminalGuard(movementType, guardStatus)) {
    return { ok: false, error: terminalGuardBlockMessage(movementType, guardStatus) }
  }

  // Control No (YY-MM-DD-SEQ, one pooled sequence per report date across assignment_order / for_interview / for_ojt) is handed out by
  // gm_file_movement itself (assign_ao_control_no, #1751): a count done here raced with other filings and with deleted rows.

  // The movement columns only. gm_file_movement derives and writes everything
  // else in the same transaction: the submitter / reviewer (the caller), the
  // review status (assignment_order -> deployed, for_interview / for_ojt ->
  // acknowledged, a parked duplicate -> needs_review), the applied flag, the
  // prior status / detachment snapshot (taken from the LOCKED row, so a
  // cancel reverts to what the guard really had), the DB-clock reviewed_at, the
  // duplicate link and the employees flip (status, plus the new detachment for an
  // assignment_order). It refuses a row that carries one of those (22023).
  const row: Record<string, unknown> = buildAoQuickFileRow({
    guardId, detachmentId, movementType, reportDate, reportTime, shift, soundedOff, soundedOffAtIso, sicId, remarks,
    firearmKind: aoFirearmKind, firearmMakeCal: aoFirearmMakeCal, firearmSerial: aoFirearmSerial, firearmLicValidity: aoFirearmLicValidity,
  })

  // Advisory training-eligibility snapshot — mirrors lib/movements/submit.ts.
  // The stamp feeds the Records "Training gap" filter, the CSV column, and the
  // weekly ao-training-gap digest; without it the admin quick-file path is
  // invisible to all three. Never blocks — any failure files the AO without a
  // snapshot. Runs for duplicate-flagged rows too — an audit fact either way.
  if (movementType === 'assignment_order') {
    try {
      const { getAssignmentTrainingWarnings } = await import('@/lib/training/retro-admin')
      const w = (await getAssignmentTrainingWarnings([guardId])).get(guardId)
      if (w) {
        row.training_warning = {
          reason: w.reason,
          curriculum_id: w.curriculumId,
          curriculum_name: w.curriculumName,
          worst_due_at: w.worstDueAt,
          grace_ends_at: w.graceEndsAt,
          past_grace: w.severity === 'past_grace',
          mode: w.mode,
          checked_at: new Date().toISOString(),
        }
      }
    } catch (e) {
      console.error('[movements] training-eligibility check failed for guard (filing continues)', { guardId, error: e })
    }
  }

  // Licence report-mode warning (#2408), the same pre-check the regular admin path runs (lib/movements/submit.ts). Only the REPORT-mode
  // warning is decided here: in `enforce` the filing RPC below is the authority and refuses with `licenceBlocked` (it also takes the
  // override reason), and a pre-check that cannot run adds no warning and refuses nothing (the RPC checks again under the guard's lock).
  let licenceWarning: { state: LicenceBlockedState; date: string | null } | undefined
  const pre = await precheckLicencePosting(supabase as never, guardId, {
    status: statusForMovement(movementType),
    ...(movementType === 'assignment_order' ? { detachment_id: detachmentId } : {}),
  })
  if (pre.ok && pre.check.blocked && !pre.check.enforced) {
    licenceWarning = { state: pre.check.state as LicenceBlockedState, date: pre.check.date }
  }

  // ONE call, NO retry (mirrors the admin path of lib/movements/submit.ts): the
  // RPC takes the guard's row lock, compares the status read above, checks for a
  // duplicate under that lock (a same guard + type + date + detachment row parks
  // this one in needs_review, applying nothing; a cancelled or withdrawn earlier
  // AO is no duplicate), INSERTs, and flips employees.status. Anything but
  // `committed` means the filing was rejected, or its outcome cannot be proven;
  // either way there are no post-commit effects below. A conflict was decided
  // under the lock and nothing was written; the admin re-files after re-checking
  // the guard. A retry after an unknown outcome could file twice.
  const outcome = await fileMovementViaRpc(supabase as unknown as FileMovementRpcClient, {
    row,
    expectedStatus: guardStatus,
    dupNotes: DUP_AUTOFLAG_NOTES,
    // A Deployment editor's reason after a licence refusal (form key, sent only after the box); the RPC alone decides whether it counts.
    licenceOverrideReason: normalizeLicenceReason(formData.get('licenceOverrideReason')),
    assignAoControlNo: true,
  })
  if (outcome.kind !== 'committed') {
    // Constant message; ids / enums only (h14): the database's own text never leaves the mapper.
    console.error('[movements] AO-style movement filing not committed', {
      kind: outcome.kind,
      code: outcome.kind === 'conflict' || outcome.kind === 'store_set' || outcome.kind === 'report_exists' ? undefined : (outcome.code ?? undefined),
      guardId,
    })
    if (outcome.kind === 'licence_blocked') {
      // Nothing written: the fixed licence sentence and, for a Deployment editor (canOverride), the reason box's flag.
      return { ok: false, error: outcome.message, licenceBlocked: { state: outcome.state, date: outcome.licenceDate, canOverride: outcome.canOverride } }
    }
    return { ok: false, error: outcome.message }
  }
  const movementId = outcome.id
  const isDup = outcome.duplicateOf !== null

  // RBTD lifecycle: filing an Assignment Order for a guard with an open
  // approved_back_to_duty RBTD advances that RBTD to back_to_duty and links it.
  // Routed through transitionMovement (audit + revalidate fan-out). Runs after
  // the filing committed (the RPC flipped the guard to on_duty in the same
  // transaction) so the guard is already On Duty when the RBTD closes. A duplicate
  // was parked unapplied, so it advances nothing.
  if (movementType === 'assignment_order' && !isDup) {
    const { data: openRbtd } = await (supabase as any)
      .from('guard_movement_reports')
      .select('id')
      .eq('guard_id', guardId)
      .eq('movement_type', 'request_back_to_duty')
      .eq('review_status', 'approved_back_to_duty')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (openRbtd?.id) {
      const adv = await transitionMovement({
        movementId: openRbtd.id,
        fromStatus: 'approved_back_to_duty',
        toStatus: 'back_to_duty',
        actorId: user.id,
        actorRole: 'admin',
        resultingMovementId: movementId,
        // revalidate:false / no revalidatePath — the only caller that reaches this branch is MovementPanel.submitAOLike
        // (the legacy AO path; AssignmentOrderForm's create branch is unreachable because MovementPanel routes the AO
        // family around the registry). QuickFileModal.handleSubmitted router.refresh()es on success, and
        // MovementPanel's catch does on a rejection (one render per click).
        revalidate: false,
      })
      if (!adv.ok) {
        console.error('[rbtd] AO filed but RBTD advance failed', { rbtdId: openRbtd.id, error: adv.error })
      }
    }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.movement.create,
    resourceType: 'guard_movement_report',
    resourceId: movementId,
    metadata: { movement_type: movementType, control_no: outcome.aoControlNo ?? null, is_duplicate: isDup },
  }).catch(() => {})

  // no revalidatePath — MovementPanel.submitAOLike is the only reachable caller: QuickFileModal.handleSubmitted
  // router.refresh()es on success and MovementPanel's catch does on a rejection (one render per click).
  // A parked duplicate posted nothing, so it carries no warning.
  return { ok: true, id: movementId, ...(licenceWarning && !isDup ? { licenceWarning } : {}) }
}

// Thin wrapper — see lib/movements/submit.ts for the shared pipeline.
//
// requireAdmin() is the load-bearing check, NOT submitMovement's
// requireSectionEdit('deployment'): that one applies the classification axis,
// which only narrows admins, so lib/admin-rbac/require.ts:33 waves every
// non-admin straight through. Worse for this entry point than for its
// supervisor twin — the movement-TYPE allow-list (canSupervisorFileMovement)
// only applies when audience is 'supervisor', so with audience 'admin' a plain
// guard could file ANY movement type against ANY employee.
export async function adminSubmitMovement(formData: FormData) {
  await requireAdmin()
  // submitMovement (lib/movements/submit.ts) already re-checks
  // requireSectionEdit('deployment') internally, but that's an imported
  // helper the static authz checker can't see across the file boundary —
  // asserted again here explicitly so this export doesn't read as
  // role-gate-only. Additive, not a replacement for requireAdmin() above
  // (see the comment block preceding this function for why that one stays).
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  // revalidate:false / no revalidatePath — the only caller is MovementPanel (typed-form and generic submit paths):
  // QuickFileModal.handleSubmitted router.refresh()es on success and MovementPanel's catch does on a rejection
  // (one render per click).
  // The Deployment editor's licence override reason (a form key, only sent after a licence_blocked refusal): forwarded to the RPC, which alone
  // decides whether it counts (licence_override_actor_ok). A blank or non-string value is no reason.
  const licenceOverrideReason = normalizeLicenceReason(formData.get('licenceOverrideReason'))
  return submitMovement(formData, { audience: 'admin', licenceOverrideReason: licenceOverrideReason || undefined, revalidate: false })
}

// Admin-only delete. The user invoked it from a confirmation dialog client-side;
// we still re-check role here so a non-admin can't bypass via the network.
//
// Round-trip count was 7 (createClient → getUser → profile-role → select
// photos → storage.remove → delete → audit-log) which from PH → ap-south-1
// at ~250-400ms each totals 2-3s. Compressed by:
//   1. DELETE ... RETURNING photo_urls — collapses select+delete to one
//      round-trip and avoids racing the SELECT against MVCC visibility.
//   2. Storage cleanup + audit log fire-and-forget after the DB commit
//      returns. Neither blocks user-perceived correctness; the DB delete
//      is the only operation the user is waiting on.
//
// opts.revalidate (default off) is for a caller that only router.push()es after the await
// (DeleteMovementButton with redirectTo). Callers that router.refresh() leave it off, so a
// click stays one render.
//
// A lost response (no SQLSTATE refusal: status 0, a gateway 5xx, a connection-class code) may follow a
// DELETE that committed (#2124), so the row is re-read by id: gone = deleted (audited with
// `confirmed_after: 'lost_response'`, because attribution is then inferred and another admin may have
// deleted it in between; photo_count comes from the pre-read), but only when the pre-read saw the row.
// A pre-read that succeeded and found no row means it was already gone (the "already deleted" copy, no
// audit); a pre-read that errored, a failed re-read, and a re-read that still finds the row all keep the
// uncertain answer: the DELETE may still be in flight behind a lock and commit later.
export async function deleteMovementReport(
  id: string,
  opts: { revalidate?: boolean } = {},
): Promise<{ ok: true } | { ok: false; error: string; uncertain?: true }> {
  if (!id) return { ok: false, error: 'Missing id' }
  const supabase = await createClient()

  const access = await getAdminAccess()
  if (!access?.isSuperAdmin) return { ok: false, error: 'Only a super-admin can delete a movement report.' }

  // A return the roster import filed cannot be deleted (the database refuses it for every
  // session role); answer in plain words instead of surfacing the trigger's error.
  const { data: target, error: targetError } = await (supabase as any)
    .from('guard_movement_reports')
    .select('movement_type, submitted_by, notes, photo_urls')
    .eq('id', id)
    .maybeSingle()
  if (target && isSystemFiledImportReturn(target)) {
    return { ok: false, error: SYSTEM_FILED_IMPORT_RETURN_REFUSAL }
  }
  // A Resignation the nightly run filed is never deleted either (the row guard refuses it for every session role): cancel it instead.
  if (target && isAutoFiledResignation(target)) {
    return { ok: false, error: AUTO_FILED_RESIGNATION_LOCKED_REFUSAL }
  }

  // Audit + opt-in revalidate, shared by the normal success and the settled lost response.
  const finishDelete = (photoCount: number, confirmedAfter?: 'lost_response'): { ok: true } => {
    // No direct Storage removal: every deletion goes through the retirement
    // protocol (20261019121900), so the nightly orphan cron claims the now
    // unreferenced files under the write barrier — shared files stay. (The old
    // session-client remove was a silent no-op anyway: photos has no DELETE policy.)
    // Fire-and-forget audit; the .catch keeps a rejection from killing the action.
    void logAuditEvent({
      action: AUDIT_ACTIONS.movement.delete,
      resourceType: 'guard_movement_report',
      resourceId: id,
      metadata: confirmedAfter ? { photo_count: photoCount, confirmed_after: confirmedAfter } : { photo_count: photoCount },
    }).catch(() => {})

    // Revalidate only on opt-in: a push-only caller needs it for fresh Back/Forward on Next 16;
    // the refreshing callers (MovementRowActions, DeleteMovementButton without redirectTo) do not.
    if (opts.revalidate === true) revalidatePath('/dashboard/admin/deployment/guard-movement')
    return { ok: true }
  }

  // Single round-trip: gm_delete_movement deletes the row under its locks and reads its photo_urls back.
  const { data: deleted, error, status } = await (supabase as any).rpc('gm_delete_movement', { p_id: id })
  if (error) {
    // Never the database text (h34 / h14): the handlers toast this verbatim. Fixed sentence, a constant message and the code only.
    console.error('[movements] delete failed', { movementId: id, code: error.code })
    // postgrest-js resolves a dropped connection / gateway failure as a returned error (status 0, no SQLSTATE), and the DELETE may have
    // committed first (house rule S): only a real refusal may say nothing changed. Otherwise outcome-unknown copy; `uncertain` makes the
    // client repaint once.
    if (!isDefiniteRefusal(error, status)) {
      // #2124: settle it by re-reading the row, but only "gone" is conclusive. A pre-read that found no row means it was already gone
      // (or hidden) before we deleted, so it is not our delete; a pre-read that errored proves nothing about "gone". Still there does
      // NOT prove the DELETE failed: it may be in flight behind a lock and commit later, so that stays outcome-unknown too.
      const unknown = {
        ok: false as const,
        uncertain: true as const,
        error: "We couldn't confirm the movement report was deleted. Refresh the page to check before trying again.",
      }
      if (targetError) return unknown
      if (!target) {
        return { ok: false, error: 'That movement report was already deleted or you no longer have access to it. Refresh the page.' }
      }
      const { data: still, error: readError } = await (supabase as any)
        .from('guard_movement_reports')
        .select('id')
        .eq('id', id)
        .maybeSingle()
      if (readError || still) return unknown
      // The marker says attribution is inferred: another admin may have deleted it in between.
      return finishDelete(Array.isArray(target.photo_urls) ? target.photo_urls.length : 0, 'lost_response')
    }
    return { ok: false, error: 'Could not delete the movement report — nothing was changed. Try again.' }
  }
  // Not a success: no revalidate, no audit row, no photo cleanup. not_found = already deleted (a double click, another tab) or hidden.
  switch (deleted?.status) {
    case 'deleted':
      break
    case 'not_found':
      return { ok: false, error: 'That movement report was already deleted or you no longer have access to it. Refresh the page.' }
    case 'provenance_unverified':
      return { ok: false, error: `This movement report is held for a super-admin check and cannot be deleted yet. ${HELD_CLEAR_HINT}` }
    case 'referenced':
      return { ok: false, error: 'This movement report is still referenced by another record, so it cannot be deleted.' }
    default:
      console.error('[movements] delete failed', { movementId: id, code: 'unexpected_reply' })
      return { ok: false, error: 'Could not delete the movement report — nothing was changed. Try again.' }
  }

  const photoUrls = (Array.isArray(deleted.photo_urls) ? deleted.photo_urls : []) as string[]
  return finishDelete(photoUrls.length)
}

// ── Borrowed-guard lifecycle (Spec B2) ───────────────────────────────────────
// returnBorrowedMovement: manual "Return now" — ONE gm_return_borrowed call = ONE transaction (guard row lock first, then the guard's
// open loans; PR 4b's ONE return rule, the same as the nightly job's):
//   * the guard's only open loan, and the guard still shows the loan's state -> restored to their home store + on_duty, loan stamped
//     (`returned`); a home store that has since closed is refused first, unless the admin confirmed "restore without a store" (#1778);
//   * the only open loan but the guard is NOT in the loan's state (resigned, on leave, moved by an order ...) -> the loan is closed and
//     the guard is left exactly where they are (`stamped`): the answer carries a notice and the admins get a "check their placement"
//     notification (O24), because that return does not look like a normal one;
//   * two or more open loans -> refused with the counted sentence (`other_open_loan`), nothing written.
// Idempotent (a second click on an already-returned loan is a no-op success). Admin-only, gated the same way as createAOLikeMovement
// (requireSectionEdit('deployment') is permissive for supervisors, so we hard-check the admin role on profiles.roles and RETURN — not
// throw — to honor the discriminated-result contract). The page's row read below is only an early exit and the guard id for the
// closed-store prompt; the database re-decides everything under its locks.
export async function returnBorrowedMovement(
  formData: FormData,
): Promise<
  | { ok: true; followUp?: string; restoredWithoutStore?: true; notice?: string }
  | { ok: false; error: string; outcomeUnknown?: true; storeClosed?: StoreClosedInfo; licenceBlocked?: LicenceBlocked }
> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const { data: actorProfile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle()
  if (!isAdminRole(activeRolesOf(actorProfile))) {
    return { ok: false, error: 'Only admins can return a borrowed guard.' }
  }
  // Complementary axis: read-only deployment classifications may not mutate.
  const editGate = await requireSectionEdit('deployment')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const id = String(formData.get('movementId') ?? '')
  if (!id) return { ok: false, error: 'Missing movement id.' }
  // The admin's answer to the closed-store confirm; only the exact value 'true' counts, and only the confirmed retry sends it.
  const confirmClosedStore = formData.get('confirmClosedStore') === 'true'
  // A Deployment editor's licence override reason (sent only after a licence_unprovable refusal); the RPC alone decides whether it counts.
  const licenceOverrideReason = normalizeLicenceReason(formData.get('licenceOverrideReason'))

  const { data: row } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, guard_id, review_status, returned_at, prior_detachment_id')
    .eq('id', id)
    .maybeSingle()
  if (!row || row.review_status !== 'borrowed') return { ok: false, error: NOT_ACTIVE_LOAN_MESSAGE }
  if (row.returned_at) return { ok: true } // already returned — idempotent

  const outcome = await returnBorrowedViaRpc(supabase as unknown as ReturnRpcClient, id, {
    unassignIfStoreClosed: confirmClosedStore,
    ...(licenceOverrideReason ? { licenceOverrideReason } : {}),
  })

  switch (outcome.kind) {
    case 'licence':
      // The person's security licence is expired / missing and the return cannot be proven; nothing was written. A Deployment editor
      // (info.canOverride) gets the reason box and retries with licenceOverrideReason; everyone else reads the fixed sentence.
      console.error('[borrowed-return] licence refusal, nothing committed', { movementId: id, code: 'licence_unprovable' })
      return { ok: false, error: outcome.message, ...(outcome.info ? { licenceBlocked: { unprovable: true as const, ...outcome.info } } : {}) }
    case 'store_closed': {
      console.error('[borrowed-return] closed-store refusal, nothing committed', { movementId: id, code: 'store_closed' })
      const guardName = await readGuardName(supabase, row.guard_id)
      const storeClosed: StoreClosedInfo = {
        kind: 'revert', canConfirm: true, guardName,
        detachmentId: outcome.detachmentId, detachmentName: outcome.detachmentName, endDate: outcome.endDate,
      }
      return { ok: false, error: closedStoreMessage(storeClosed), storeClosed }
    }
    case 'refused':
      console.error('[borrowed-return] refused, nothing committed', { movementId: id, code: outcome.code })
      return { ok: false, error: outcome.message }
    case 'unknown':
      console.error('[borrowed-return] outcome unknown', { movementId: id, code: outcome.code ?? undefined })
      return { ok: false, error: outcome.message, outcomeUnknown: true }
    case 'ok':
      break
  }
  if (outcome.how === 'already_returned') return { ok: true } // a concurrent return won — idempotent, nothing to record

  const guardId = outcome.guardId ?? (row.guard_id as string)
  void logAuditEvent({
    action: AUDIT_ACTIONS.movement.borrowed_return,
    resourceType: 'guard_movement_report',
    resourceId: id,
    metadata: {
      guard_id: guardId,
      // The store the guard actually landed on: null when the closed-store confirm took it off, and when the loan was only closed.
      restored_detachment_id:
        outcome.how === 'stamped' || outcome.storeClosedUnassigned ? null : (outcome.restoredDetachmentId ?? row.prior_detachment_id ?? null),
      how: outcome.how,
      ...(outcome.storeClosedUnassigned ? { store_closed_unassigned: outcome.storeClosedUnassigned } : {}),
    },
  }).catch(() => {})

  // no revalidatePath — the borrowed-guards caller router.refresh()es (one render per click).
  if (outcome.how === 'stamped') {
    await notifyLoanReturnCheck(supabase, guardId)
    return { ok: true, notice: STAMPED_NOTICE }
  }
  if (outcome.storeClosedUnassigned) {
    return { ok: true, followUp: restoredWithoutStoreFollowUp(await readGuardName(supabase, guardId)), restoredWithoutStore: true }
  }
  return { ok: true }
}

/** O24: tells the admins to check a guard whose loan was closed without moving them (the registry kind the nightly job also raises,
 *  reason `not_moved`). Best-effort: the return has already committed, so a failure here is logged with a constant line and ignored.
 *  The guard's name is never sent (constant title/body); the code only rides in the payload, which the notice's link searches by. */
async function notifyLoanReturnCheck(supabase: Awaited<ReturnType<typeof createClient>>, guardId: string): Promise<void> {
  try {
    const { data } = await (supabase as any).from('employees').select('guard_code').eq('id', guardId).maybeSingle()
    const guardCode = typeof data?.guard_code === 'string' && data.guard_code.length > 0 ? data.guard_code : null
    await notifyAdmins({
      allFailed: 'queue',
      type: 'deployment.loan_return_check',
      priority: 'medium',
      resourceType: 'employees',
      resourceId: guardId,
      title: 'A returned loan needs a placement check',
      body: 'A borrowed guard\'s loan was closed with Return now, but the guard was not moved because their record no longer matched the loan. Check where the guard is placed.',
      payload: { guard_id: guardId, ...(guardCode ? { guard_code: guardCode } : {}), reason: 'not_moved', loans_closed: 1 },
    })
  } catch {
    console.error('[borrowed-return] placement-check notice failed')
  }
}

/** The guard's name for a closed-store message / followUp; null when unreadable. Never logged (h14). */
async function readGuardName(supabase: Awaited<ReturnType<typeof createClient>>, guardId: string): Promise<string | null> {
  const { data } = await (supabase as any).from('employees').select('full_name').eq('id', guardId).maybeSingle()
  return typeof data?.full_name === 'string' && data.full_name.length > 0 ? data.full_name : null
}

// extendBorrowedReturn: push the expected_return date of an active loan later.
// Admin-only, same gate. expected_return is a DATE column, so a yyyy-mm-dd
// string is the expected form value.
export async function extendBorrowedReturn(formData: FormData): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const { data: actorProfile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle()
  if (!isAdminRole(activeRolesOf(actorProfile))) {
    return { ok: false, error: 'Only admins can extend a borrowed return.' }
  }
  // Complementary axis: read-only deployment classifications may not mutate.
  const editGate = await requireSectionEdit('deployment')
  if (!editGate.ok) return { ok: false, error: editGate.error }

  const id = String(formData.get('movementId') ?? '')
  const newDate = String(formData.get('expectedReturn') ?? '')
  if (!id || !newDate) return { ok: false, error: 'Missing id or date.' }

  const { data: row } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, review_status, returned_at, expected_return')
    .eq('id', id)
    .maybeSingle()
  if (!row || row.review_status !== 'borrowed' || row.returned_at) return { ok: false, error: 'Loan is not active.' }
  // Server mirror of the client guard: an extension must push the date LATER
  // (yyyy-mm-dd compares lexicographically = chronologically).
  if (row.expected_return && newDate <= String(row.expected_return)) {
    return { ok: false, error: 'New return date must be later than the current return date.' }
  }

  // The database re-decides under its locks (G10): only 'extended' is a success, and nothing is claimed otherwise.
  const { data: result, error, status } = await (supabase as any).rpc('gm_extend_borrowed_return', { p_id: id, p_new: newDate })
  if (error) {
    console.error('[movements] extend failed', { movementId: id, code: typeof error.code === 'string' ? error.code : undefined })
    if (!isDefiniteRefusal(error, status)) {
      return { ok: false, error: "We couldn't confirm the new return date was saved. Refresh the page to check, then try again." }
    }
    if (error.code === '42501') return { ok: false, error: 'You do not have permission to extend this loan.' }
    return { ok: false, error: 'Could not extend the return date — nothing was changed. Try again.' }
  }
  switch (result) {
    case 'extended':
      break
    case 'not_active':
      return { ok: false, error: 'Loan is not active.' }
    case 'not_later':
      return { ok: false, error: 'New return date must be later than the current return date.' }
    case 'not_found':
      return { ok: false, error: 'That loan no longer exists or you no longer have access to it. Refresh the page.' }
    default:
      console.error('[movements] extend failed', { movementId: id, code: 'unexpected_reply' })
      return { ok: false, error: 'Could not extend the return date — nothing was changed. Try again.' }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.movement.borrowed_extend,
    resourceType: 'guard_movement_report',
    resourceId: id,
    metadata: { expected_return: newDate },
  }).catch(() => {})

  // no revalidatePath — the borrowed-guards caller router.refresh()es (one render per click).
  return { ok: true }
}

/** Rehire-flag read for the AO-form warning panel (PR12). Read-only;
 *  admin tier + deployment view via canViewSection (NOT the redirecting
 *  requireAdminSection — wrong for actions). Returns plain serializable data.
 *  Failure degrades to { flag: null } — the panel is advisory and must never
 *  break the form. */
export async function getRehireFlagForGuard(
  guardId: string,
): Promise<{ ok: true; flag: RehireFlag | null; canTag: boolean } | { error: string }> {
  try {
    const access = await getAdminAccess()
    if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) return { error: 'Not authorized' }
    // `canTag` rides back with the flag so RehireFlagWarning can hide its
    // "Add blocking clearance tag" button. It is deliberately keyed on
    // HUMAN-RESOURCES, not deployment: the button calls
    // createRehireClearanceTag, which pairs requireAdmin() +
    // requireSectionEdit('human-resources'). The key follows the ACTION's own
    // gate, not the page it renders on (the #890 ruling) — this panel lives on
    // the deployment AO form but writes a non-conforming tag.
    // Returned from the reader rather than threaded as a prop because the only
    // mount point is AssignmentOrderForm, whose props come from the shared
    // MovementFormProps registry type — an HR-specific prop there would touch
    // every movement form for one button.
    const canTag = !!access?.isAdmin && canEditSection(access, 'human-resources')
    if (!guardId) return { ok: true, flag: null, canTag }
    const flags = await loadRehireFlags(createAdminClient(), [guardId])
    const flag = flags.get(guardId) ?? null
    return { ok: true, flag: flag?.flagged || flag?.clearanceTag ? flag : null, canTag }
  } catch {
    return { ok: true, flag: null, canTag: false }
  }
}

// Advisory training-eligibility check for assignment-time warnings
// (spec: training-assignment-gate). Read-only; failure degrades to "no
// warnings" — an advisory can never break filing UI. Admin tier + deployment
// view: the read is service-role and canViewSection alone admits a classified non-admin.
export async function getTrainingWarningsForGuards(
  guardIds: string[],
): Promise<{ ok: true; warnings: Record<string, AssignmentTrainingWarning> } | { error: string }> {
  try {
    const access = await getAdminAccess()
    if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) return { error: 'Not authorized' }
    // Selection is page-scoped; the cap is a defensive ceiling, not a working limit.
    const ids = Array.from(new Set(guardIds.filter(Boolean))).slice(0, 200)
    if (ids.length === 0) return { ok: true, warnings: {} }
    const map = await getAssignmentTrainingWarnings(ids)
    return { ok: true, warnings: Object.fromEntries(map) }
  } catch (e) {
    // Degrade silently for the caller, but leave a trace — otherwise the warning
    // just stops appearing everywhere with nothing in the logs. Mirrors the same
    // check's catch in submitMovement.
    console.error('[movements] training-eligibility check failed (advisory skipped):', e)
    return { ok: true, warnings: {} }
  }
}
