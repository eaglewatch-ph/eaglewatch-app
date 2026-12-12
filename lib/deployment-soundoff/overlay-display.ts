// lib/deployment-soundoff/overlay-display.ts
//
// The client-safe half of the arrival overlay: its shape and the pure
// redeployment rule. Kept apart from overlay.ts, whose loader reaches the
// service-role admin client (server-only), so a client component such as
// ArrivalChip can import these without pulling server code into its bundle.

import type { ArrivalShift } from './arrival-status'

export type ArrivalOverlay = {
  /** Only the OPEN states surface as an overlay; confirmed guards get none. */
  state: 'pending' | 'overdue'
  detachmentId: string | null
  detachmentName: string | null
  shift: ArrivalShift | null
  effectiveDate: string
  deadline: string
}

/**
 * Whether a guard's pending arrival is for a DIFFERENT post than the one they
 * currently occupy — the design's "row-4" rule. Drives the chip's location
 * suffix (formatArrivalChip's `isRedeployment`). A guard with no current post
 * (null) is a first deployment, not a redeployment.
 */
export function computeIsRedeployment(
  overlay: ArrivalOverlay,
  guardCurrentDetachmentId: string | null,
): boolean {
  return (
    overlay.detachmentId != null &&
    guardCurrentDetachmentId != null &&
    overlay.detachmentId !== guardCurrentDetachmentId
  )
}
