// Pure gesture math for the queue-page swipe-to-act rows. No React, no DOM —
// unit-tested in swipe-machine.test.ts. SwipeActionsRow owns the touch
// listeners + element refs and delegates every decision here so the state
// machine stays deterministic and testable. (Sprint 10 PR1, spec §2.1.)

/** Per-button reveal width (px). 2 buttons → 160px reveal. ≥44px touch target. */
export const SWIPE_BTN_WIDTH = 80

/** Movement past this many px in the dominant axis locks the gesture's
 *  direction. At or below it we haven't committed to horizontal vs vertical. */
export const SWIPE_LOCK_THRESHOLD = 10

/** Fraction of the reveal width the card must be dragged past to snap OPEN on
 *  release; otherwise it snaps closed. */
export const SWIPE_SNAP_RATIO = 0.4

export type SwipeAxis = 'horizontal' | 'vertical'

/** Total reveal width for N trailing buttons (clamped at 0). */
export function revealWidth(actionCount: number): number {
  return Math.max(0, actionCount) * SWIPE_BTN_WIDTH
}

/**
 * Decide whether a drag has committed to an axis yet.
 * @param dx signed horizontal delta from gesture start (px)
 * @param dy signed vertical delta from gesture start (px)
 * @returns 'horizontal' | 'vertical' once past the lock threshold, else null.
 */
export function resolveAxisLock(dx: number, dy: number): SwipeAxis | null {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (Math.max(ax, ay) <= SWIPE_LOCK_THRESHOLD) return null
  return ax > ay ? 'horizontal' : 'vertical'
}

/**
 * Clamp a proposed translateX into the openable range. We only reveal trailing
 * (left-swipe) actions, so the card translates within [-width, 0]; any
 * right-drag past closed is pinned at 0.
 */
export function clampOffset(proposed: number, width: number): number {
  return Math.max(-width, Math.min(0, proposed))
}

/**
 * On release, snap OPEN or CLOSED based on how far the card was dragged.
 * @param offset current (clamped, ≤0) translateX
 * @param width  reveal width
 */
export function snapTarget(offset: number, width: number): 'open' | 'closed' {
  if (width <= 0) return 'closed'
  return Math.abs(offset) >= width * SWIPE_SNAP_RATIO ? 'open' : 'closed'
}
