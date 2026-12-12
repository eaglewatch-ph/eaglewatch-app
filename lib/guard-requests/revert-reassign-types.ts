// Types for revertRequestAndReassign (a 'use server' file may export only async functions, so they live here).

import type { LicenceBlocked } from '@/lib/movements/licence-gate'

export type RevertReassignInput = {
  request_id: string
  /** Which revert: a cancel, or an undo of the approval. */
  kind: 'cancel' | 'unapprove'
  reason?: string | null
  /** A Deployment editor's reason for posting a person whose security licence is expired / missing (sent only on the retry after `licenceBlocked`;
   *  both steps carry it: step (b) is itself a posting of the same guard). The database decides whether it counts. */
  licenceOverrideReason?: string
  /** The open store the guard is to be reassigned to. */
  detachmentId: string
  /** The movement the admin was shown (the `movementId` of the refusal that opened the prompt): step (a) acts only on it (R4-B1). */
  expectedMovementId?: string
  /** The restore store the admin was shown (the `restoreDetachmentId` of the same refusal): step (a) refuses when the request now restores elsewhere (R1-B3). */
  expectedRestoreDetachmentId?: string
}

export type RevertReassignLink = { label: string; href: string }

export type RevertReassignResult =
  /** Nothing was done beyond (at most) refusing: the gate, the pick, or the revert itself (step (a) unknown / refused: no step (b)). */
  | {
      ok: false
      error: string
      /** Step (a)'s reply was lost: the guard may have been reverted (and left without a store) although nothing was reassigned. The
       *  caller must repaint once (the announce helper breadcrumbs and says so); every other refusal changed nothing. */
      outcomeUnknown?: true
      /** Step (a) was refused by the expired-licence duty block (nothing changed): the caller asks a Deployment editor for a reason
       *  (`canOverride`) and retries with `licenceOverrideReason`; anyone else reads `error`. */
      licenceBlocked?: LicenceBlocked
    }
  | {
      ok: true
      /** reassigned: the guard is on the picked store. not_needed: reverted, the guard was not left store-less, no order filed.
       *  store_less: reverted, the order was refused. duplicate_pending: reverted, an identical earlier order has not moved the guard.
       *  unconfirmed: reverted, the filing's reply was lost and the guard is not on the picked store (as far as one read can tell).
       *  guard_changed: reverted, but the guard's status or store changed before the order (nothing filed, nothing overwritten). */
      outcome: 'reassigned' | 'not_needed' | 'store_less' | 'duplicate_pending' | 'unconfirmed' | 'guard_changed'
      /** The ready sentence (fixed copy plus the store's name; never an exception text). */
      message: string
      link?: RevertReassignLink
      /** Step (a)'s OTHER follow-up warnings (a kept movement, an RBTD not reversed, ...), without the "restored without a store" sentence
       *  the reassign outcome supersedes (step (a)'s own `otherFollowUp`). Toasted next to the message for every step (b) outcome. Absent when step (a) had none. */
      revertWarning?: string
    }
