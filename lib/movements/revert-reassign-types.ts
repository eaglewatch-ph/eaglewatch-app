// Types for revertMovementAndReassign (a 'use server' file may export only async functions, so they live here). The result is the
// Guard Request one: same outcomes, same fixed copy, same toast (lib/guard-requests/revert-reassign-announce.ts).

import type { MovementStatus } from '@/lib/movements/status-transitions'

export type { RevertReassignResult } from '@/lib/guard-requests/revert-reassign-types'

/** Which Guard Movement revert step (a) runs: the cancel / resubmit / withdraw transitions, or Borrowed "Return now". */
export type MovementRevertKind = 'cancel' | 'resubmit' | 'withdraw' | 'return'

export type RevertMovementReassignInput = {
  movementId: string
  kind: MovementRevertKind
  /** The row's status the admin acted from (cancel / resubmit only). */
  fromStatus?: MovementStatus
  /** The transition's reason (withdraw requires one). */
  reason?: string | null
  /** A Deployment editor's reason for posting a person whose security licence is expired / missing (sent only on the retry after
   *  `licenceBlocked`; both steps carry it). The database decides whether it counts. */
  licenceOverrideReason?: string
  /** The open store the guard is to be reassigned to. */
  detachmentId: string
}
