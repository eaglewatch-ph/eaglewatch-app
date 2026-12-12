// lib/movements/row-actions-items.ts
//
// Pure helper — NO React, NO server deps, NO 'use client' / 'use server'.
// Decides the ordered list of action items for a given movement row.
// Unit-testable under vitest with zero mocking.

import {
  movementManualTargets,
  movementTransitionActionLabel,
  type MovementStatus,
} from './transitions-data'

export type MovementActionKey =
  | 'acknowledge'
  | 'approve_btd'      // RBTD only: pending|flagged → approved_back_to_duty
  | 'confirm_borrowed' // on_duty_borrowed only: pending|needs_review → borrowed
  | 'flag'
  | 'back_to_pending'  // undo an acknowledgment: acknowledged → pending (reverts status)
  | 'reset_pending'
  | 'confirm_awol'
  | 'nudge'
  | 'withdraw'
  | 'cancel'
  | 'close_on_duty'   // queue only: an approved back-to-duty request whose guard is already on duty; Cancel with a fixed reason
  | 'copy'
  | 'change_status'   // records only: opens the status widget in a dialog (replaces the hidden Change Status block)
  | 'edit'            // out-guards, new-guards, records, borrowed: link to the full editor (was the separate Edit button)
  | 'extend'          // borrowed only, open loan: opens the Extend return date dialog
  | 'delete'
  | 'file_movement'    // tracker only: quick-file a new movement for this guard
  | 'file_request'     // tracker only: quick-file a new guard request for this guard

/** Which UI group this item belongs to — the component uses this to
 *  insert DropdownMenuSeparators between groups. */
export type MovementActionGroup = 'review' | 'lifecycle' | 'danger'

export type MovementRowActionItem = {
  key: MovementActionKey
  label: string
  kind: 'normal' | 'danger'
  group: MovementActionGroup
}

/** The list tabs that share the stacked row layout (main button, "Action ···", Details ▾) and whose menu
 *  carries "Edit record": every tab (the Queue joined in #2609 PR 3b-2a; it used to keep a blue Edit + grey Action side by side). */
export const STACKED_ROW_TABS: ReadonlySet<MovementRowActionContext['tab']> = new Set(['out-guards', 'new-guards', 'records', 'borrowed', 'queue'])

export function isStackedRowTab(tab: MovementRowActionContext['tab']): boolean {
  return STACKED_ROW_TABS.has(tab)
}

export type MovementRowActionContext = {
  tab: 'queue' | 'out-guards' | 'new-guards' | 'records' | 'borrowed'
  reviewStatus: string
  /** Canonical movement_type. Now drives the type-aware canonical map (Batch B):
   *  - request_back_to_duty rows offer "Approve (Back to Duty)" instead of Acknowledge;
   *  - on_duty_borrowed rows offer "Confirm Borrowed" instead of Acknowledge.
   *  Optional so legacy callers omitting it get the non-restricted (ordinary) behavior. */
  movementType?: string
  /** out-guards overdue bucket only — gates confirm_awol / nudge. "Returned to duty" is the row's
   *  primary button ("Mark returned"), never a menu item. */
  isOverdue?: boolean
  isSuperAdmin: boolean
  /** borrowed tab only — true when the loan has already been returned.
   *  Suppresses the Cancel action (a returned loan can't be cancelled).
   *  Copy and Delete remain available as normal. */
  isReturned?: boolean
  /** tracker only — enables the "File movement…" + "File request…" quick-file menu
   *  items. Absent (or false) on every non-tracker surface so the items never appear
   *  in the GM queue, records, mobile cards, borrowed, or guard-request tables. */
  canQuickFile?: boolean
  /** borrowed only — true when the caller can open the Extend return date dialog (passes `onExtend`). Same pattern
   *  as canQuickFile: absent on every other surface so the item never appears there. */
  canExtend?: boolean
  /** Portal supervisor view (Task 9) — when explicitly false, narrow the
   *  final menu to the read-only-safe items only (copy details + quick-file).
   *  Every review/lifecycle/danger action is admin-only. Default/undefined
   *  behaves exactly like today (no narrowing) — every existing admin call
   *  site is unaffected. */
  viewerIsAdmin?: boolean
  /** Classification axis — `canEditSection(access, 'deployment')`. When
   *  explicitly false the viewer is an ADMIN holding a read-only deployment
   *  classification, so every write item is refused server-side; narrow to
   *  copy-details and File request. Distinct from `viewerIsAdmin:false` above, which
   *  KEEPS both quick-file items (a supervisor legitimately files movements
   *  via submitGuardMovement) — a read-only admin keeps ONLY copy details and
   *  File request: filing a movement is denied (adminSubmitMovement /
   *  createAOLikeMovement both pair requireSectionEdit('deployment')), a
   *  request is not. Default/undefined = no narrowing. */
  canEdit?: boolean
  /** A return the roster import filed (isSystemFiledImportReturn): bookkeeping that already moved
   *  the guard, so no transition, withdraw, cancel or delete is offered (the server refuses them with
   *  "Recorded by the roster import — correct the roster sheet instead."). Copy details and the tracker
   *  quick-file items stay; Edit (notes, effective date) is rendered by the component, not this list. */
  systemFiledImportReturn?: boolean
  /** A Resignation the nightly run filed (isAutoFiledResignation, #2607): only Acknowledge, Cancel and (from needs review) Reset to pending exist
   *  for it, plus Edit and the read items; no Flag, Undo, Withdraw or Delete (the row guard refuses them). Whether the viewer may act at all
   *  is the caller's `canEdit` (false for HR, medical and read-only admins), which strips the rest. */
  autoFiledResignation?: boolean
  /** out-guards only — a status-only row (no movement on file): the menu is only the two quick-file
   *  items; every other action needs a movement id, and the guard's profile / AWOL case are links on the row. */
  statusOnly?: boolean
  /** The guard's current status is already on duty (queue projection `guard_already_on_duty`). With an approved
   *  back-to-duty request on the queue tab it adds "Close request (already on duty)" as the first lifecycle item. */
  guardAlreadyOnDuty?: boolean
  /** Queue only: the row shows its main button (getQueueRowMainAction), so that action is left out of the menu (like Out Guards'
   *  "Mark returned", which the menu never lists). Absent = the menu lists every action, as before. */
  mainActionShown?: boolean
}

/** The Queue row's one main button (#2609 PR 3b-2a): the next step a reviewer takes on this row, or null when the row offers none
 *  (a viewer, the portal, a roster-import return, an auto-filed Resignation the viewer cannot act on, a Done section, a possible-duplicate
 *  return, which can only be reset or flagged). `file_assignment_order` is not a menu item: it opens the existing quick-file on the guard.
 *  The handlers behind the other keys are the SAME ones the menu runs (a discipline-case approval still opens the individual note dialog). */
export type QueueMainActionKey = 'acknowledge' | 'approve_btd' | 'confirm_borrowed' | 'close_on_duty' | 'file_assignment_order'

export type QueueMainAction = { key: QueueMainActionKey; label: string }

/** Statuses whose rows wait for a review decision; any other status is a Done row (no main button). */
const QUEUE_MAIN_REVIEW_STATUSES: ReadonlySet<string> = new Set(['pending', 'needs_review', 'flagged'])

export function getQueueRowMainAction(ctx: MovementRowActionContext): QueueMainAction | null {
  if (ctx.tab !== 'queue') return null
  if (ctx.canEdit === false || ctx.viewerIsAdmin === false || ctx.systemFiledImportReturn) return null
  const isRbtd = ctx.movementType === 'request_back_to_duty'
  const manual = new Set(movementManualTargets(ctx.movementType ?? null, ctx.reviewStatus as MovementStatus))
  if (isRbtd && ctx.reviewStatus === 'approved_back_to_duty') {
    if (ctx.guardAlreadyOnDuty && manual.has('cancelled')) {
      return { key: 'close_on_duty', label: 'Close request (already on duty)' }
    }
    return { key: 'file_assignment_order', label: 'File Assignment Order' }
  }
  if (!QUEUE_MAIN_REVIEW_STATUSES.has(ctx.reviewStatus)) return null
  // Exactly one accept verb survives the type carve-outs (see the review group below). A needs-review return has none.
  if (manual.has('approved_back_to_duty')) return { key: 'approve_btd', label: 'Approve return' }
  if (manual.has('acknowledged')) return { key: 'acknowledge', label: movementTransitionActionLabel(ctx.reviewStatus, 'acknowledged') }
  if (manual.has('borrowed')) return { key: 'confirm_borrowed', label: movementTransitionActionLabel(ctx.reviewStatus, 'borrowed') }
  return null
}

/** The menu items an auto-filed Resignation keeps (see `autoFiledResignation`). */
const AUTO_FILED_RESIGNATION_KEYS: ReadonlySet<string> = new Set([
  'acknowledge', 'reset_pending', 'cancel', 'edit', 'copy', 'file_movement', 'file_request',
])

// ── Main function ────────────────────────────────────────────────────────────

/**
 * Returns the ordered list of action items for a movement row.
 *
 * DERIVE-THEN-NARROW (Batch B, retires the old hand-maintained Sets): the
 * transition-backed items are DERIVED from the canonical type-aware map
 * (movementManualTargets), then NARROWED by explicit menu policy:
 *   - transition items are queue-tab only;
 *   - flagged → pending is pill-only (the menu's pending-target items are the
 *     acknowledged-undo and the needs_review reset);
 *   - records is a historical archive: no withdraw/cancel; its status changes go through ONE
 *     "Change status…" item (opens the status widget), never direct menu items;
 *   - a returned loan can't be cancelled;
 *   - withdraw XOR cancel falls out of the machine (withdrawn is only ever a
 *     target where the menu prefers it) but the else-if keeps it explicit.
 *
 * Ordering (matches visual groups in the component):
 *   GROUP review:     acknowledge | approve_btd | confirm_borrowed → flag →
 *                     back_to_pending → reset_pending (needs_review only) →
 *                     confirm_awol → nudge
 *   GROUP lifecycle:  withdraw | cancel → copy
 *   GROUP danger:     delete
 *
 * Print is NOT in the menu — it is rendered under the Movement chip on every
 * tab as a plain link.
 */
export function getMovementRowActionItems(
  ctx: MovementRowActionContext,
): MovementRowActionItem[] {
  const { tab, reviewStatus, movementType, isOverdue, isSuperAdmin, isReturned } = ctx
  // canQuickFile is used inline below (not destructured to keep it explicit at the use site)
  const items: MovementRowActionItem[] = []
  const manual = new Set(
    movementManualTargets(movementType ?? null, reviewStatus as MovementStatus),
  )
  // Withdraw belongs to the system filer: drop it BEFORE the lifecycle if / else-if, or it wins over Cancel and the filter below leaves no Cancel (R1-B9)
  if (ctx.autoFiledResignation) manual.delete('withdrawn')
  const label = (to: MovementStatus) => movementTransitionActionLabel(reviewStatus, to)

  // ── REVIEW GROUP — derived from the canonical map ─────────────────────────
  if (tab === 'queue') {
    // Exactly one of these three "accept" verbs survives the type carve-outs:
    // acknowledge (ordinary types), approve_btd (RBTD), confirm_borrowed (loan).
    if (manual.has('acknowledged')) {
      items.push({ key: 'acknowledge', label: label('acknowledged'), kind: 'normal', group: 'review' })
    }
    if (manual.has('approved_back_to_duty')) {
      items.push({ key: 'approve_btd', label: label('approved_back_to_duty'), kind: 'normal', group: 'review' })
    }
    if (manual.has('borrowed')) {
      items.push({ key: 'confirm_borrowed', label: label('borrowed'), kind: 'normal', group: 'review' })
    }
    if (manual.has('flagged')) {
      items.push({ key: 'flag', label: label('flagged'), kind: 'normal', group: 'review' })
    }
    // pending target, narrowed: the menu offers the acknowledged-undo and the
    // needs_review reset; flagged → pending stays pill-only (existing policy).
    if (manual.has('pending') && reviewStatus === 'acknowledged') {
      items.push({ key: 'back_to_pending', label: label('pending'), kind: 'normal', group: 'review' })
    }
    if (manual.has('pending') && reviewStatus === 'needs_review') {
      items.push({ key: 'reset_pending', label: label('pending'), kind: 'normal', group: 'review' })
    }
  }

  // Records: ONE item opens the existing MovementStatusActions widget in a dialog (every target, confirmation and
  // discipline-case note behaves as before). Same gate as MovementDetailsBody's Change Status block; the portal,
  // roster-import returns and read-only admins are narrowed out below like every other write item.
  if (tab === 'records' && !['cancelled', 'withdrawn'].includes(reviewStatus) && manual.size > 0) {
    items.push({ key: 'change_status', label: 'Change status…', kind: 'normal', group: 'review' })
  }

  // Borrowed: Extend leads the menu for an open loan (a closed loan has no return date left to move).
  if (tab === 'borrowed' && !isReturned && ctx.canExtend) {
    items.push({ key: 'extend', label: 'Extend return date…', kind: 'normal', group: 'lifecycle' })
  }

  // AWOL actions: out-guards tab + overdue only (not transition-backed).
  if (tab === 'out-guards' && isOverdue) {
    items.push({ key: 'confirm_awol', label: 'Confirm AWOL (Verified)', kind: 'normal', group: 'review' })
    items.push({ key: 'nudge', label: 'Nudge supervisor', kind: 'normal', group: 'review' })
  }

  // ── LIFECYCLE GROUP — derived, with the records/returned-loan narrowing ──
  if (
    tab === 'queue' && movementType === 'request_back_to_duty' && reviewStatus === 'approved_back_to_duty'
    && ctx.guardAlreadyOnDuty && ctx.canEdit !== false && manual.has('cancelled')
  ) {
    items.push({ key: 'close_on_duty', label: 'Close request (already on duty)', kind: 'normal', group: 'lifecycle' })
  }
  if (tab !== 'records') {
    if (manual.has('withdrawn')) {
      items.push({ key: 'withdraw', label: label('withdrawn'), kind: 'normal', group: 'lifecycle' })
    } else if (manual.has('cancelled') && !(tab === 'borrowed' && isReturned)) {
      items.push({ key: 'cancel', label: label('cancelled'), kind: 'normal', group: 'lifecycle' })
    }
  }

  // Order on every tab: Extend (Borrowed), Edit record, File a different movement, File a guard request, Copy
  // details, then Close request / Withdraw / Cancel (pushed above), Delete.
  const fileItems: MovementRowActionItem[] = ctx.canQuickFile
    ? [
        { key: 'file_movement', label: 'File a different movement', kind: 'normal', group: 'lifecycle' },
        { key: 'file_request', label: 'File a guard request', kind: 'normal', group: 'lifecycle' },
      ]
    : []
  const copyItem: MovementRowActionItem = { key: 'copy', label: 'Copy details', kind: 'normal', group: 'lifecycle' }
  if (isStackedRowTab(tab)) {
    const extendItems = items.filter((i) => i.key === 'extend')
    const lifecycleSoFar = items.filter((i) => i.group === 'lifecycle' && i.key !== 'extend')
    const rest = items.filter((i) => i.group !== 'lifecycle')
    items.length = 0
    items.push(...rest, ...extendItems, { key: 'edit', label: 'Edit record', kind: 'normal', group: 'lifecycle' }, ...fileItems, copyItem, ...lifecycleSoFar)
  } else {
    items.push(copyItem, ...fileItems)
  }

  // ── DANGER GROUP ──────────────────────────────────────────────────────────
  if (isSuperAdmin) {
    items.push({ key: 'delete', label: 'Delete', kind: 'danger', group: 'danger' })
  }

  // Portal supervisor narrowing — applied LAST so it uniformly strips every
  // review/lifecycle/danger item regardless of tab/status/type, leaving only
  // the two read-only-safe actions (copy is always present; quick-file items
  // are present only when canQuickFile was already true).
  if (ctx.viewerIsAdmin === false) {
    return items.filter((i) => i.key === 'copy' || i.key === 'file_movement' || i.key === 'file_request')
  }

  // Status-only row: only the two quick-file items (no movement exists to edit, copy, withdraw or delete).
  const base = ctx.statusOnly
    ? items.filter((i) => i.key === 'file_movement' || i.key === 'file_request')
    : items

  // Roster-import return narrowing — nothing here may revert or re-apply the import's move. Edit
  // (notes, effective date) stays.
  const narrowed = ctx.systemFiledImportReturn
    ? base.filter((i) => i.key === 'copy' || i.key === 'edit' || i.key === 'file_movement' || i.key === 'file_request')
    : base

  // Auto-filed Resignation narrowing (#2607): the three moves the row guard allows, Edit and the read items.
  const autoNarrowed = ctx.autoFiledResignation
    ? narrowed.filter((i) => AUTO_FILED_RESIGNATION_KEYS.has(i.key))
    : narrowed

  // Read-only-classification narrowing — applied after the portal one so an admin whose `deployment`
  // classification is read-only is stripped of everything but the read affordance and a request: every
  // other item posts a write the server refuses (the review/lifecycle transitions all pair
  // requireSectionEdit('deployment'), deleteMovementReport does too — isSuperAdmin bypasses
  // classifications anyway, so a Delete that survives here belongs to someone canEdit is true for —
  // and File movement lands on adminSubmitMovement). File request is the deliberate exception: a
  // viewer may file a guard request (the modal opens locked to requests, see TrackerTabContent), so it
  // stays wherever a request is fileable. Runs over the import-return result too, so that branch cannot
  // hand a viewer File movement.
  if (ctx.canEdit === false) {
    return autoNarrowed.filter((i) => i.key === 'copy' || i.key === 'file_request')
  }

  // The Queue row's main button is not repeated in the menu.
  const main = ctx.mainActionShown ? getQueueRowMainAction(ctx) : null
  return main ? autoNarrowed.filter((i) => i.key !== main.key) : autoNarrowed
}
