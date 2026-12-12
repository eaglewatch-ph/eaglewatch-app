'use client'
// Shared admin transition dispatch for guard-request row UIs. Extracted from
// the byte-identical dispatch functions in GuardRequestExpandedPanel
// (RequestStatusActions) and RequestsRecordsRowActions (AdminRowActions).
// The `pending` target branches on the row's current status: flagged rows
// un-flag (unflagRequest), approved rows undo the approval (unapproveRequest).

import { useState } from 'react'
import { toast } from 'sonner'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { approveRequest, flagRequest, unflagRequest } from '@/app/dashboard/admin/deployment/guard-request/actions'
import { cancelRequest, unapproveRequest } from '@/lib/guard-requests/actions'
import {
  announceFollowUp,
  announceConfirmedRestore,
  useStoreClosedPrompt,
} from '@/components/movements/StoreClosedRevertDialog'
import { runRevertReassign } from './revert-reassign-announce'
import type { RequestStatus } from './types'
import type { ApprovalSnapshot } from './approval-snapshot'

export type RequestTransitionTarget = 'approved' | 'flagged' | 'cancelled' | 'pending'

// The fixed failure sentence's verb and past participle per transition (house rule S: never a caught value's text).
const FAILURE_WORDS: Record<RequestTransitionTarget | 'unflag', readonly [string, string]> = {
  approved: ['Approve', 'approved'],
  flagged: ['Send back', 'sent back'],
  cancelled: ['Cancel', 'cancelled'],
  pending: ['Undo approval', 'undone'],
  unflag: ['Return to Pending', 'returned to Pending'],
}

export function useRequestStatusDispatch(row: { id: string; status: RequestStatus; approval_snapshot: ApprovalSnapshot }) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  // Cancel / undo-approval of a materialized request can put the guard back on a store that has since closed: the server
  // refuses first (nothing changed); an admin confirms in the prompt, which callers render as `storeClosedDialog`.
  const storeClosed = useStoreClosedPrompt()

  async function dispatch(to: RequestTransitionTarget) {
    const unflag = to === 'pending' && row.status === 'flagged'
    let reason: string | null = null
    if (to === 'flagged') {
      reason = window.prompt('Reason for sending back for changes?')
      if (reason === null) return
      if (!reason.trim()) { toast.error('Sending back for changes requires a non-empty reason.'); return }
    } else if (to === 'cancelled' || to === 'pending') {
      reason = window.prompt(
        `Reason for ${unflag ? 'returning to Pending' : to === 'pending' ? 'undoing approval' : 'cancelling'} (optional):`,
      )
      if (reason === null) return
    }
    await run(to, unflag, reason)
  }

  async function run(to: RequestTransitionTarget, unflag: boolean, reason: string | null, confirmClosedStore?: true, licenceOverrideReason?: string, movementId?: string, restoreDetId?: string) {
    setBusy(true)
    try {
      const r =
        to === 'approved'  ? await approveRequest({ request_id: row.id, expected: row.approval_snapshot }) :
        to === 'flagged'   ? await flagRequest({ request_id: row.id, reason: reason ?? '' }) :
        to === 'pending'   ? (unflag
                               ? await unflagRequest({ request_id: row.id, reason: reason ?? null })
                               : await unapproveRequest({ request_id: row.id, reason: reason ?? null, confirmClosedStore, licenceOverrideReason, expectedMovementId: movementId, expectedRestoreDetachmentId: restoreDetId })) :
                             await cancelRequest({ request_id: row.id, reason: reason ?? null, confirmClosedStore, licenceOverrideReason, expectedMovementId: movementId, expectedRestoreDetachmentId: restoreDetId })
      const owed = noteServerReached() // an ok runs the refresh below; a returned error owes the refresh an earlier rejection left
      if (!r.ok) {
        // R4-B1: the movement the FIRST refusal named rides every retry and the reassign.
        const movementIdNow = movementId ?? ('movementId' in r ? r.movementId : undefined)
        const restoreDetIdNow = restoreDetId ?? ('restoreDetachmentId' in r ? r.restoreDetachmentId : undefined)   // R1-B3: the store the refusal named
        // X2: a cancel / undo-approval may also reassign the guard to an open store instead of leaving them without one.
        const reassign = (detachmentId: string) =>
          runRevertReassign(
            { request_id: row.id, kind: to === 'cancelled' ? 'cancel' : 'unapprove', reason, detachmentId, ...(licenceOverrideReason ? { licenceOverrideReason } : {}), ...(movementIdNow ? { expectedMovementId: movementIdNow } : {}), ...(restoreDetIdNow ? { expectedRestoreDetachmentId: restoreDetIdNow } : {}) },
            storeClosed.refresh, storeClosed.intercept,
          )
        // The licence retry keeps the closed-store answer THIS call carried (never confirms a store the editor was not asked about); the store-confirm
        // retry keeps the licence reason THIS call carried (the editor is not asked twice).
        if (storeClosed.intercept(r, () => run(to, unflag, reason, true, licenceOverrideReason, movementIdNow, restoreDetIdNow), reassign, (lr) => run(to, unflag, reason, confirmClosedStore, lr, movementIdNow, restoreDetIdNow))) {
          if (owed) await safeRefresh()
          return
        }
        toast.error(r.error)
        if (owed) await safeRefresh()
        return
      }
      const verb =
        to === 'approved' ? 'approved' :
        to === 'flagged'  ? 'sent back for changes'  :
        to === 'pending'  ? (unflag ? 'returned to Pending' : 'unapproved (back to pending)') :
                            'cancelled'
      toast.success(`Request ${verb}.`)
      if (confirmClosedStore) announceConfirmedRestore(r)
      else announceFollowUp('followUp' in r ? r.followUp : undefined, 'restoredWithoutStore' in r ? r.restoredWithoutStore : undefined)
      await safeRefresh() // awaited before `busy` drops (the finally): the row stays locked until the probe is decided
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', `guard-requests:${to === 'pending' && unflag ? 'unflag' : to}`)
      // The call itself rejected (network drop, deploy, server crash): the change may have landed with only the response lost,
      // so repaint from the server's props. Awaited before `busy` drops (the finally), so the row stays locked until the probe is decided.
      const [verb, done] = FAILURE_WORDS[to === 'pending' && unflag ? 'unflag' : to]
      toast.error(actionFailureText(e, maybeDoneText(verb, done)))
      if (!isSignedOutRejection(e)) await safeRefresh()
    } finally {
      setBusy(false)
    }
  }

  return { busy, dispatch, storeClosedDialog: storeClosed.dialog }
}
