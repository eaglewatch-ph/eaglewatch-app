// lib/movements/transitions-data.ts
//
// Data-only state machine descriptor for guard_movement_reports.review_status.
// Server-safe: no 'use client', no imports of server-only modules. Imported by:
//   - lib/movements/status-transitions.ts    (runtime guard `isAllowedMovementTransition`)
//   - app/dashboard/admin/deployment/guard-movement/guard-movement-config.tsx
//     (typed config consumed by the shared queue-page shell)
//
// Both consumers agree on the same allow-list so the runtime guard and the
// UI's allowed-targets dropdown can never drift. The type-aware derivations
// below (movementAllowedTransitions, movementManualTargets, movementPrimaryTarget,
// movementTransitionActionLabel, illegalMovementTransitionMessage) are the
// canonical source for menu / pill / widget / keyboard / funnel — everything
// derives from these functions rather than maintaining its own carve-out sets.

import { MOVEMENT_LABEL } from '@/lib/movements/labels'

export type MovementStatus =
  | 'pending'
  | 'acknowledged'
  | 'flagged'
  | 'cancelled'
  | 'withdrawn'
  | 'approved_back_to_duty'
  | 'back_to_duty'
  | 'needs_review'
  | 'deployed'
  | 'borrowed'

export const MOVEMENT_ALLOWED_TRANSITIONS: Record<MovementStatus, readonly MovementStatus[]> = {
  // Regular leave + the RBTD approve/hold entry points.
  pending:      ['acknowledged', 'flagged', 'cancelled', 'withdrawn', 'approved_back_to_duty', 'borrowed'],
  // flagged ↔ acknowledged are LATERAL moves between two already-applied states
  // (both flip employees.status on entry), so flagged → acknowledged is a no-op
  // on employees — see the acknowledged comment below.
  flagged:      ['pending', 'acknowledged', 'cancelled', 'withdrawn', 'approved_back_to_duty'],
  // acknowledged → pending is the admin "undo my acknowledgment" path. The
  // transitionMovement funnel reverts employees.status + detachment_id back
  // to the snapshot taken on ack, then clears reviewer_id / reviewed_at /
  // applied_to_status so the row is genuinely pending again.
  //
  // acknowledged ↔ flagged is a LATERAL move: both are "applied" states (flag
  // applies employees.status on entry exactly like acknowledge), so switching
  // between them is a pure review-status annotation change. transitionMovement
  // touches NEITHER the apply nor the revert path for this edge, so
  // applied_to_status + the prior_status / prior_detachment_id snapshot are
  // PRESERVED (a later → pending revert still finds the snapshot it needs to
  // restore the guard). This is strictly better than the old "undo to pending,
  // then flag" detour, which momentarily un-applied + re-applied the guard's
  // status (coverage flicker + two audit rows). (F2) RBTD never enters
  // acknowledged — enforced centrally in transitionMovement (RBTD has its own
  // approve lifecycle: pending|flagged → approved_back_to_duty → back_to_duty).
  //
  // acknowledged → withdrawn is intentionally NOT allowed. An acknowledged
  // movement has already been applied to employees.status. Use Cancel for the
  // revert path (which triggers the employees.status snapshot revert).
  acknowledged: ['pending', 'flagged', 'cancelled'],
  // RBTD-only return states.
  approved_back_to_duty: ['pending', 'cancelled', 'back_to_duty'], // pending=undo approval; back_to_duty=AO auto-advance only
  back_to_duty:          ['approved_back_to_duty'],                // AO-cancellation reversal only
  // Spec A: an applied Assignment Order = a guard put ON duty. Its only exit is
  // Cancel, which reverts employees.status + detachment_id to the pre-deploy
  // snapshot (mirrors acknowledged → cancelled). Never a manual entry target —
  // deployed rows are INSERTED in this state by the AO write paths, not
  // transitioned into it.
  deployed:     ['cancelled'],
  // Spec B B2: a confirmed loan. pending → borrowed (admin confirm of a
  // supervisor-filed on_duty_borrowed) moves the guard to the borrowing
  // detachment + snapshots home; borrowed → cancelled reverts. Return is an
  // in-place returned_at stamp, NOT a review_status transition. Gated per-row
  // to movement_type='on_duty_borrowed' in the queue UI + server.
  borrowed:     ['cancelled'],
  cancelled:    [],
  // withdrawn is a terminal state — same finality as cancelled but initiated
  // by the filer (or admin on their behalf) before acknowledgment.
  withdrawn:    [],
  // needs_review is the quiet holding state for auto-detected duplicate
  // movements: parked, nothing applied, awaiting admin resolution. It is
  // system-set only (on duplicate detection) — never a manual target — so it
  // does NOT appear in any other status's target list. The admin resolutions:
  // accept (→acknowledged), escalate (→flagged), send back (→pending), reject
  // (→cancelled).
  needs_review: ['acknowledged', 'flagged', 'pending', 'cancelled'],
} as const

// ---------------------------------------------------------------------------
// Movement-type carve-outs (Batch B, 2026-06-10).
//
// The base map above is the review_status state machine — which edges exist at
// all. Several edges are additionally legal only for specific movement_types:
//   - 'borrowed' is the confirm step of an On Duty – Borrowed loan;
//   - 'approved_back_to_duty' / 'back_to_duty' are the RBTD lifecycle;
//   - an RBTD never enters 'acknowledged' (it approves instead);
//   - an On Duty – Borrowed never enters 'acknowledged' (it confirms instead).
// These rules used to be scattered (funnel ad-hoc guards, pill filters, widget
// filters, hand-maintained Sets in row-actions-items). They now live in ONE
// declarative table; movementAllowedTransitions(type, from) is the canonical
// function every consumer (menu, pill, widget, keyboard, funnel) derives from.
// Adding a future type with special edges = one line in a table below.
// ---------------------------------------------------------------------------

/** Statuses only specific movement types may ENTER. A type not listed for a
 *  target is denied that edge even when the base map allows it. Unknown/null
 *  types are denied too (fail closed). */
const TYPE_RESTRICTED_TARGETS: Partial<Record<MovementStatus, readonly string[]>> = {
  borrowed:              ['on_duty_borrowed'],
  approved_back_to_duty: ['request_back_to_duty'],
  back_to_duty:          ['request_back_to_duty'],
}

/** Statuses specific movement types may NEVER enter, from anywhere. */
const TYPE_DENIED_TARGETS: Record<string, readonly MovementStatus[]> = {
  // RBTD has its own approve lifecycle — acknowledging would dead-end the RBTD
  // and orphan the AWOL case it closes.
  request_back_to_duty: ['acknowledged'],
  // A loan is CONFIRMED into 'borrowed', never generically acknowledged —
  // acknowledging would apply the borrow but leave the row stranded outside
  // the Borrowed tab (review_status = 'acknowledged').
  on_duty_borrowed: ['acknowledged'],
}

/** Extra per-type edges beyond the base map. */
const TYPE_EXTRA_EDGES: Record<string, Partial<Record<MovementStatus, readonly MovementStatus[]>>> = {
  // A duplicate-parked loan can be accepted directly as a confirmed borrow —
  // the loan analogue of needs_review → acknowledged for other types. The
  // funnel's isApplyingTransition already covers needs_review → borrowed.
  on_duty_borrowed: { needs_review: ['borrowed'] },
}

/** Edges only AUTOMATION takes: legal in the machine (the funnel accepts
 *  them) but excluded from every human-facing menu. */
const AUTOMATIC_ONLY_EDGES: ReadonlyArray<readonly [MovementStatus, MovementStatus]> = [
  ['approved_back_to_duty', 'back_to_duty'],  // filing the AO advances the RBTD
  ['back_to_duty', 'approved_back_to_duty'],  // cancelling that AO walks it back
]

/** THE canonical allowed-transitions function: base map + per-type extra
 *  edges, minus per-type denials and type-restricted targets. */
export function movementAllowedTransitions(
  movementType: string | null | undefined,
  from: MovementStatus,
): readonly MovementStatus[] {
  const type = movementType ?? ''
  const base = MOVEMENT_ALLOWED_TRANSITIONS[from] ?? []
  const extra = TYPE_EXTRA_EDGES[type]?.[from] ?? []
  const denied = new Set(TYPE_DENIED_TARGETS[type] ?? [])
  return [...base, ...extra].filter((to) => {
    if (denied.has(to)) return false
    const allowedTypes = TYPE_RESTRICTED_TARGETS[to]
    if (allowedTypes && !allowedTypes.includes(type)) return false
    return true
  })
}

/** Type-aware state-machine guard. Replaces the old 2-arg form — every check
 *  must now know the movement type (type-blind checks were the source of the
 *  scattered ad-hoc guards). */
export function isAllowedMovementTransition(
  movementType: string | null | undefined,
  from: MovementStatus,
  to: MovementStatus,
): boolean {
  return movementAllowedTransitions(movementType, from).includes(to)
}

/** The subset of allowed transitions a HUMAN may pick (pill, ⋯ menu, widget,
 *  keyboard, Batch C's detail-page select). Excludes automatic-only edges. */
export function movementManualTargets(
  movementType: string | null | undefined,
  from: MovementStatus,
): readonly MovementStatus[] {
  return movementAllowedTransitions(movementType, from).filter(
    (to) => !AUTOMATIC_ONLY_EDGES.some(([f, t]) => f === from && t === to),
  )
}

/** Keyboard 'a' / primary row action target: an RBTD approves to Back to
 *  Duty, a pending or duplicate-parked On Duty – Borrowed confirms into
 *  'borrowed', everything else acknowledges. Colocated with the carve-out
 *  tables so the primary action can never drift from the map (the
 *  consistency invariant is unit-tested). */
export function movementPrimaryTarget(
  movementType: string | null | undefined,
  from: MovementStatus | string,
): MovementStatus {
  if (movementType === 'request_back_to_duty') return 'approved_back_to_duty'
  if (
    movementType === 'on_duty_borrowed' &&
    (from === 'pending' || from === 'needs_review')
  ) {
    return 'borrowed'
  }
  return 'acknowledged'
}

/** One label source for transition ACTIONS (OOS#4) — the verb a button/menu
 *  item shows for "move this row to <to>". The status NOUNS ("Acknowledged",
 *  "Approved — Back to Duty") stay in the taxonomy / STATUS_OPTS — different
 *  vocabulary. */
export function movementTransitionActionLabel(
  from: MovementStatus | string,
  to: MovementStatus,
): string {
  switch (to) {
    case 'acknowledged':          return 'Acknowledge'
    case 'approved_back_to_duty': return 'Approve (Back to Duty)'
    case 'borrowed':              return 'Confirm Borrowed'
    case 'pending':               return from === 'needs_review' ? 'Reset to Pending' : 'Back to Pending'
    case 'flagged':               return 'Flag'
    case 'cancelled':             return 'Cancel'
    case 'withdrawn':             return 'Withdraw'
    // back_to_duty / deployed are unreachable on the human path
    // (movementManualTargets never returns them), so this raw-key fallback
    // never surfaces in UI.
    default:                      return to
  }
}

/** Friendly error copy for a type-aware rejection — the funnel surfaces this
 *  to toasts, so the common denials explain the correct action. */
export function illegalMovementTransitionMessage(
  movementType: string | null | undefined,
  from: MovementStatus,
  to: MovementStatus,
): string {
  if (movementType === 'request_back_to_duty' && to === 'acknowledged') {
    return 'A Request Back to Duty cannot be acknowledged — use "Approve (Back to Duty)" instead.'
  }
  if (movementType === 'on_duty_borrowed' && to === 'acknowledged') {
    return 'An On Duty – Borrowed movement cannot be acknowledged — use "Confirm Borrowed" instead.'
  }
  if (to === 'borrowed' && movementType !== 'on_duty_borrowed') {
    return 'Only an On Duty – Borrowed movement can be confirmed as borrowed.'
  }
  if (to === 'approved_back_to_duty' && movementType !== 'request_back_to_duty') {
    return 'Only a Request Back to Duty can be approved back to duty.'
  }
  const label = (movementType && MOVEMENT_LABEL[movementType]) || movementType || 'movement'
  return `Illegal transition for ${label}: ${from} → ${to}`
}
