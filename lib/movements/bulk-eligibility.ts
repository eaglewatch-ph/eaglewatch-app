// lib/movements/bulk-eligibility.ts
//
// Which Guard Movements a bulk action may touch, and the caps that bound a
// "select all matching" run (spec §5.3). Client-safe: pure data + one pure
// function, imported by the server resolver, `bulkTransitionMovements` (the
// per-row guard at run time) and, in Task 7, the queue UI (button gating).
// One definition, so what the dialog promises is exactly what the run does.

import { MOVEMENT_LABEL, PRINTABLE_MOVEMENT_TYPES } from '@/lib/movements/labels'
import {
  SYSTEM_FILED_AO_PRINT_REFUSAL,
  SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
  isSystemFiledAo,
  isSystemFiledImportReturn,
} from '@/lib/movements/system-filed'
import { movementManualTargets, type MovementStatus } from '@/lib/movements/transitions-data'

export type GmBulkAction = 'acknowledge' | 'approve_rbtd' | 'flag' | 'cancel' | 'print'

/** Eligible rows per action (after eligibility and exclusions). */
export const GM_BULK_CAP = 200
/** Matching rows the resolver will READ (raw, before exclusions) before refusing. */
export const GM_RESOLVE_READ_CAP = 5000
/** Rows per `bulkTransitionMovements` call (the client sends chunks of this size). */
export const GM_CHUNK = 25

export type GmActionWithTarget = Exclude<GmBulkAction, 'print'>

export const GM_ACTION_TARGET: Record<GmActionWithTarget, MovementStatus> = {
  acknowledge: 'acknowledged',
  approve_rbtd: 'approved_back_to_duty',
  flag: 'flagged',
  cancel: 'cancelled',
}

/** The status a bulk run was asked to move rows to → the action it is. */
export function gmActionForStatus(toStatus: MovementStatus): GmActionWithTarget | null {
  for (const a of Object.keys(GM_ACTION_TARGET) as GmActionWithTarget[]) {
    if (GM_ACTION_TARGET[a] === toStatus) return a
  }
  return null
}

/** The sections a row may be in for each action. Cancel has NO list: it is allowed
 *  from every section the canonical transition map allows it from (pending,
 *  needs_review, flagged, acknowledged, approved_back_to_duty, deployed, borrowed),
 *  so a hard-coded list could only drift from the map and regress the old
 *  infer-the-status behaviour. */
export const ACTION_FROM: Record<Exclude<GmActionWithTarget, 'cancel'>, readonly MovementStatus[]> = {
  acknowledge: ['pending'],
  approve_rbtd: ['pending', 'flagged'],
  flag: ['pending'],
}

const ACTION_VERB: Record<GmActionWithTarget, string> = {
  acknowledge: 'acknowledged',
  approve_rbtd: 'approved',
  flag: 'flagged',
  cancel: 'cancelled',
}

/** Status NOUNS exactly as the queue's section headers print them
 *  (`MOVEMENT_STATUS_TAXONOMY` in guard-movement-config.tsx — a test pins the
 *  two together; the config is a UI module a `lib/` file does not import). */
export const GM_STATUS_LABEL: Record<MovementStatus, string> = {
  pending: 'Pending',
  needs_review: 'Needs Review',
  flagged: 'Flagged',
  acknowledged: 'Acknowledged',
  approved_back_to_duty: 'Approved — waiting for Assignment Order',
  deployed: 'Deployed',
  borrowed: 'Borrowed',
  cancelled: 'Cancelled',
  withdrawn: 'Withdrawn',
  // Total over MovementStatus (type-checked): the standalone section is no longer rendered, but a row can still carry
  // this status, and the skip reason must name it rather than print the raw key.
  back_to_duty: 'Back to Duty',
}

/**
 * Movement types that must keep a bulk button disabled while a row of that
 * type is selected (the client's quick pre-check; the resolver re-checks every
 * row). Derived from the canonical maps so a new type or carve-out follows:
 *  - acknowledge: types whose pending rows can't be generically acknowledged
 *    (an RBTD approves, a loan confirms);
 *  - approve_rbtd: types that can never be approved back to duty (only RBTD survives);
 *  - print: every type without a printable order.
 */
const ALL_KINDS = Object.keys(MOVEMENT_LABEL)
export const INCOMPATIBLE_KINDS: Record<GmBulkAction, string[]> = {
  acknowledge: ALL_KINDS.filter((k) => !movementManualTargets(k, 'pending').includes('acknowledged')),
  approve_rbtd: ALL_KINDS.filter((k) => !movementManualTargets(k, 'pending').includes('approved_back_to_duty')),
  flag: [],
  cancel: [],
  print: ALL_KINDS.filter((k) => !PRINTABLE_MOVEMENT_TYPES.has(k)),
}

export type GmRow = {
  id: string
  review_status: MovementStatus
  movement_type: string
  rbtd_is_discipline_case?: boolean | null
  /** Who filed it and the filing note: the system-filed rules ([X1]) key on these two. A row read without them is treated as a person's. */
  submitted_by?: string | null
  notes?: string | null
  /** The guard's name, so result dialogs can name rows that were never on the page. */
  label?: string
}

export type GmEligibility = { ok: true; fromStatus: MovementStatus } | { ok: false; reason: string }

export function gmRowEligibility(action: GmBulkAction, row: GmRow): GmEligibility {
  if (action === 'print') {
    if (!PRINTABLE_MOVEMENT_TYPES.has(row.movement_type)) return { ok: false, reason: 'Not a printable order.' }
    // [X1] a system-filed assignment order has no paperwork: skipped with a per-row reason, never printed.
    if (isSystemFiledAo(row)) return { ok: false, reason: SYSTEM_FILED_AO_PRINT_REFUSAL }
    return { ok: true, fromStatus: row.review_status }
  }
  // [D7h/X1] A return the roster import filed is not worked from the queue: no acknowledge, approve, flag or cancel
  // (status-transitions refuses it too; this is the per-row reason the dialog and the run report).
  if (isSystemFiledImportReturn(row)) return { ok: false, reason: SYSTEM_FILED_IMPORT_RETURN_REFUSAL }
  // Discipline-case RBTDs need an individual action with a written note (the
  // funnel enforces it), so bundling them in a bulk run would bypass the audit
  // trail. Checked first so this reason wins over "wrong verb".
  if (
    (action === 'acknowledge' || action === 'approve_rbtd') &&
    row.movement_type === 'request_back_to_duty' &&
    row.rbtd_is_discipline_case
  ) {
    return {
      ok: false,
      reason:
        action === 'approve_rbtd'
          ? 'Discipline-case RBTDs must be approved individually with a written note.'
          : 'Discipline-case RBTDs must be acknowledged individually with a written note.',
    }
  }
  const notFrom = {
    ok: false as const,
    reason: `Not available from ${GM_STATUS_LABEL[row.review_status]}.`,
  }
  if (action !== 'cancel' && !ACTION_FROM[action].includes(row.review_status)) return notFrom
  if (!movementManualTargets(row.movement_type, row.review_status).includes(GM_ACTION_TARGET[action])) {
    // Cancel is decided by the map alone: a miss means this section can't be cancelled.
    if (action === 'cancel') return notFrom
    return {
      ok: false,
      reason: `${MOVEMENT_LABEL[row.movement_type] ?? row.movement_type} can't be ${ACTION_VERB[action]} in bulk.`,
    }
  }
  return { ok: true, fromStatus: row.review_status }
}

/** One row of a `bulkTransitionMovements` result. Flags are only present when set. */
export type GmBulkRowResult = {
  id: string
  ok: boolean
  error?: string
  /** Ineligible for this action at run time (nothing was attempted). */
  skipped?: true
  /** ok, but the row was parked in Needs review as a possible duplicate (NOT acknowledged). */
  flaggedAsDuplicate?: true
  /** The update's outcome can't be known (lost/ambiguous response); `error` is a fixed message. */
  outcomeUnknown?: true
  /** ok, but a follow-up step needs a human; the text says what. */
  followUp?: string
  /** Skipped (with `skipped`) because the closed-store guard refused a revert; a bulk run never carries the confirm, so the row is left
   *  for its own menu. The runner links the skipped item to the movement. */
  storeClosed?: true
}
