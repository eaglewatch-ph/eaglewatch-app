import {
  movementManualTargets,
  movementPrimaryTarget,
  movementTransitionActionLabel,
  type MovementStatus,
} from '@/lib/movements/transitions-data'
import type { SwipeAction } from '@/components/admin/queue-page/types'
import { autoFiledResignationTargets, isAutoFiledResignation, isSystemFiledImportReturn, type SystemFiledRow } from '@/lib/movements/system-filed'

/**
 * Trailing swipe actions for a Guard Movement row. Mirrors the keyboard a/f
 * layer (spec §2.2 "swipe exposes the same primary actions the keyboard layer
 * (a/f) already defines per page"):
 *   - primary (green) = the row's primary target — Acknowledge, or Approve
 *     (Back to Duty) for RBTD, or Confirm Borrowed for on_duty_borrowed —
 *     resolved by movementPrimaryTarget, offered only when reachable for this
 *     row/type (movementManualTargets) and not already the current status.
 *   - flag (red)      = 'flagged' (reason required) when reachable and not
 *     already flagged.
 * Terminal / non-actionable rows return []. Labels come from the canonical
 * movementTransitionActionLabel (CLAUDE.md: movement labels via lib).
 */
export function movementSwipeActions(row: {
  movement_type: string | null
  review_status: string
} & SystemFiledRow, canActOnAutoFiledResignation = false): SwipeAction[] {
  // [D7h] a return the roster import filed takes no acknowledge / flag from the app.
  if (isSystemFiledImportReturn(row)) return []
  const from = row.review_status as MovementStatus
  // A Resignation the nightly run filed (#2607): Acknowledge only, and only for the staff who may act; never Flag.
  const auto = isAutoFiledResignation(row)
  const allowedHere = auto ? autoFiledResignationTargets(from, canActOnAutoFiledResignation) : null
  const reachable = movementManualTargets(row.movement_type, from).filter((t) => !allowedHere || allowedHere.includes(t))
  const out: SwipeAction[] = []

  const primary = movementPrimaryTarget(row.movement_type, from)
  if (primary !== from && reachable.includes(primary)) {
    out.push({
      id: primary,
      label: movementTransitionActionLabel(from, primary),
      tone: 'primary',
      to: primary,
    })
  }

  if (from !== 'flagged' && reachable.includes('flagged')) {
    out.push({
      id: 'flagged',
      label: movementTransitionActionLabel(from, 'flagged'),
      tone: 'warning',
      to: 'flagged',
      needsReason: true,
    })
  }

  return out
}
