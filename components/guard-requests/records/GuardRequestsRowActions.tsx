'use client'

// components/guard-requests/records/GuardRequestsRowActions.tsx
//
// Inline View + Cancel + Revise buttons for a guard request row. Single home:
// the supervisor branch of RequestsRecordsRowActions on the Movements &
// Requests tab (the roster's Guard Requests block, its original caller, has
// been retired) — supervisors cancel their own pending/flagged requests and
// revise their own flagged ones from here.
//
// Cancel is gated to the owner (filing supervisor) and only shown while
// the request is in a cancel-eligible state (`pending` or `flagged`).
// Revise is gated to flagged + owner across all four request types
// (vacation_leave, swap_day_off, consecutive_day_off, transfer).
//
// Notes:
//   - The "View" link points at /dashboard/admin/deployment/guard-request/:id.
//     Supervisors can't access /admin/* routes (middleware redirects), so we
//     hide the button entirely for non-admin viewers. The row itself already
//     surfaces guard / dates / status / rec; supervisors can act on flagged
//     or pending rows via Revise/Edit + Cancel without needing the admin
//     detail page.
//   - Cancel uses shadcn AlertDialog. The reason textarea is optional;
//     empty value submits as null. We call `cancelRequest({ request_id,
//     reason })` (server action from lib/guard-requests/actions.ts) inside
//     a transition so the button can show "Cancelling…" without freezing
//     the row, then a safe refresh on success (the action does not
//     revalidatePath).
//   - Revise opens the matching form component in mode='revise' inside a
//     modal overlay rendered by this component. ReviseFormSwitch (at the
//     bottom of this file) picks the right form by requestType. Each form
//     prefills from `revisePayload.initialRequest` and on submit calls
//     resubmitFlaggedRequest. We keep the modal local to the row rather
//     than threading callbacks up through the parent records table.

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { cancelRequest } from '@/lib/guard-requests/actions'
import { runRevertReassign } from '@/lib/guard-requests/revert-reassign-announce'
import {
  announceFollowUp,
  announceConfirmedRestore,
  useStoreClosedPrompt,
} from '@/components/movements/StoreClosedRevertDialog'
import type { RequestStatus, RequestType, GuardRequestRow } from '@/lib/guard-requests/types'
import RequestVacationLeaveForm from '@/components/guard-requests/forms/RequestVacationLeaveForm'
import RequestSwapDayOffForm from '@/components/guard-requests/forms/RequestSwapDayOffForm'
import RequestConsecutiveDayOffForm from '@/components/guard-requests/forms/RequestConsecutiveDayOffForm'
import RequestTransferForm from '@/components/guard-requests/forms/RequestTransferForm'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SM } from '@/lib/ui/tap-target'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { toast } from 'sonner'

const CANCEL_ELIGIBLE: ReadonlySet<RequestStatus> = new Set(['pending', 'flagged'])

export type RevisePayload = {
  requestType: RequestType
  guardId: string
  guardName: string
  guardCode: string
  detachmentId: string
  detachmentLabel: string
  /** The signed-in filer (the row's owner): names the upload folder and the account an attachment upload is checked against. */
  userId: string
  /** Includes `status` so the form can adapt banner + submit-button copy
   * between "flagged" (revise = resubmit to admin) and "pending" (edit
   * in place, no resubmit). */
  initialRequest: Pick<GuardRequestRow,
    'id' | 'status' | 'start_date' | 'end_date' | 'date_submitted' | 'reason' |
    'location_during_leave' | 'unused_recruit_benefit' |
    'supervisor_recommendation' | 'supervisor_reason' | 'supervisor_remarks'
  >
}

export default function GuardRequestsRowActions({
  requestId,
  status,
  isOwner,
  isAdmin,
  revisePayload,
}: {
  requestId: string
  status: RequestStatus
  isOwner: boolean
  /** True when the current viewer is an admin. Gates the View link, which
   * points at /admin/* and would redirect non-admin viewers. */
  isAdmin: boolean
  /** Supplied for flagged rows where in-place revise is supported.
   * All four request types are wired; ReviseFormSwitch (bottom of file)
   * picks the right form component. */
  revisePayload?: RevisePayload | null
}) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [reviseOpen, setReviseOpen] = useState(false)
  // Cancelling an approved, materialized request puts the guard back on its store: if that store has since closed the
  // server refuses first (nothing changed) and an admin may restore the guard without a store (shared prompt).
  const storeClosed = useStoreClosedPrompt()

  const canCancel = isOwner && CANCEL_ELIGIBLE.has(status)
  // All four request types now support in-place revise (Phase 4 deferred
  // polish #2). The form picker below switches on requestType. Pending
  // rows can also be revised (in-place edit, no admin re-review needed) —
  // labeled "Edit" instead of "Revise" so the supervisor knows the
  // difference.
  const canRevise =
    isOwner &&
    (status === 'flagged' || status === 'pending') &&
    !!revisePayload
  const reviseLabel = status === 'flagged' ? 'Revise' : 'Edit'

  // `movementId` / `restoreDetId`: the movement and restore store the first refusal named, carried through every retry (R4-B1, R1-B3).
  async function runCancel(confirmClosedStore?: true, licenceOverrideReason?: string, movementId?: string, restoreDetId?: string): Promise<void> {
    let res: Awaited<ReturnType<typeof cancelRequest>>
    try {
      res = await cancelRequest({
        request_id: requestId,
        reason: reason.trim() === '' ? null : reason.trim(),
        confirmClosedStore,
        licenceOverrideReason,
        expectedMovementId: movementId,
        expectedRestoreDetachmentId: restoreDetId,
      })
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'guard-requests:cancel')
      // The call itself rejected (network drop, deploy, server crash): the cancel may have landed with only the response lost.
      // The first attempt shows the sentence in the open dialog; the confirmed retry runs with the dialog already closed, so it toasts.
      const msg = actionFailureText(e, maybeDoneText('Cancel', 'cancelled'))
      if (confirmClosedStore) toast.error(msg)
      else setError(msg)
      // Awaited inside the transition: the dialog stays locked until the probe is decided.
      if (!isSignedOutRejection(e)) await safeRefresh()
      return
    }
    const owed = noteServerReached() // an ok runs the refresh below; a returned error owes the refresh an earlier rejection left
    if (!res.ok) {
      const movementIdNow = movementId ?? res.movementId
      const restoreDetIdNow = restoreDetId ?? res.restoreDetachmentId   // R1-B3: the store the refusal named
      const reassign = (detachmentId: string) =>
        runRevertReassign(
          { request_id: requestId, kind: 'cancel', reason: reason.trim() === '' ? null : reason.trim(), detachmentId, ...(licenceOverrideReason ? { licenceOverrideReason } : {}), ...(movementIdNow ? { expectedMovementId: movementIdNow } : {}), ...(restoreDetIdNow ? { expectedRestoreDetachmentId: restoreDetIdNow } : {}) },
          storeClosed.refresh, storeClosed.intercept,
        )
      if (storeClosed.intercept(res, () => runCancel(true, licenceOverrideReason, movementIdNow, restoreDetIdNow), reassign, (lr) => runCancel(confirmClosedStore, lr, movementIdNow, restoreDetIdNow))) {
        setOpen(false)
        if (owed) await safeRefresh()
        return
      }
      setError(res.error ?? 'Failed to cancel request')
      if (owed) await safeRefresh()
      return
    }
    if (confirmClosedStore) announceConfirmedRestore(res, 'Request cancelled.')
    else announceFollowUp(res.followUp, res.restoredWithoutStore)
    // cancelRequest does not revalidatePath (it would render the admin queue
    // twice per click), so re-read the page here — the row leaves its
    // cancel-eligible state and the sidebar counts move.
    setOpen(false)
    setReason('')
    await safeRefresh({ startTransition }) // the dialog is already closed (painted from the result); the row stays locked until the refreshed rows land
  }

  function onConfirmCancel() {
    setError(null)
    startTransition(async () => { await runCancel() })
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      {isAdmin && (
        <Link
          href={`/dashboard/admin/deployment/guard-request/${requestId}`}
          className={cn('text-xs rounded-md px-3 py-2 sm:px-2.5 sm:py-1 font-medium text-blue-700 border border-blue-300 bg-white hover:bg-blue-50 inline-flex items-center', TAP_SM)}
        >
          View
        </Link>
      )}
      {canRevise && revisePayload && (
        <>
          <button
            type="button"
            onClick={() => setReviseOpen(true)}
            className={cn('text-xs rounded-md px-3 py-2 sm:px-2.5 sm:py-1 font-medium text-amber-700 border border-amber-300 bg-white hover:bg-amber-50', TAP_SM)}
          >
            {reviseLabel}
          </button>
          {reviseOpen && (
            <div
              // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
              className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-2 sm:p-4 overflow-y-auto"
              onClick={() => setReviseOpen(false)}
            >
              <div className="w-full max-w-2xl my-auto" onClick={(e) => e.stopPropagation()}>
                <ReviseFormSwitch
                  payload={revisePayload}
                  onClose={() => setReviseOpen(false)}
                  onSuccess={() => setReviseOpen(false)}
                />
              </div>
            </div>
          )}
        </>
      )}
      {canCancel && (
        <AlertDialog open={open} onOpenChange={(next) => { if (!isPending) setOpen(next) }}>
          <AlertDialogTrigger asChild>
            <button
              type="button"
              className={cn('text-xs rounded-md px-3 py-2 sm:px-2.5 sm:py-1 font-medium text-rose-700 border border-rose-300 bg-white hover:bg-rose-50', TAP_SM)}
            >
              Cancel
            </button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel this guard request?</AlertDialogTitle>
              <AlertDialogDescription>
                This will mark the request as cancelled. If it was already approved
                and materialized into a movement, the movement will be rolled back
                and the guard goes back on duty, or keeps a status or store set
                after this request (a still-approved day-off or vacation that
                covers today, a newer transfer, or a later Movements-page entry).
                This action cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-1">
              <label htmlFor="cancel-reason" className="text-xs font-medium text-gray-700">
                Reason <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <Textarea
                id="cancel-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="w-full rounded"
                placeholder="Explain why you're cancelling (visible to admin in the audit log)…"
                disabled={isPending}
              />
            </div>
            {error && (
              <p className="text-xs text-rose-600">{error}</p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel className={cn(TAP_MD)} disabled={isPending}>Keep request</AlertDialogCancel>
              <AlertDialogAction
                className={cn(TAP_MD)}
                variant="destructive"
                disabled={isPending}
                onClick={(e) => {
                  // Prevent the default radix-cancel behavior so the dialog
                  // stays open during the in-flight transition. We close
                  // explicitly in onConfirmCancel on success.
                  e.preventDefault()
                  onConfirmCancel()
                }}
              >
                {isPending ? 'Cancelling…' : 'Cancel request'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {storeClosed.dialog}
    </div>
  )
}

// Picks the right form component for the given request type. Consec-DO
// gets `allowsConsecDo={true}` — we know it's true because the original
// request was filed (server gates on it at submit time). If the
// detachment's eligibility flipped between filing and now, the form's
// own validate-and-resubmit will fail at the server layer with a
// friendly error rather than silently submitting.
function ReviseFormSwitch({
  payload,
  onClose,
  onSuccess,
}: {
  payload: RevisePayload
  onClose: () => void
  onSuccess: () => void
}) {
  const common = {
    mode: 'revise' as const,
    initialRequest: payload.initialRequest,
    guardId: payload.guardId,
    guardName: payload.guardName,
    guardCode: payload.guardCode,
    detachmentId: payload.detachmentId,
    detachmentLabel: payload.detachmentLabel,
    userId: payload.userId,
    onClose,
    onSuccess,
  }
  switch (payload.requestType) {
    case 'vacation_leave':
      return <RequestVacationLeaveForm {...common} />
    case 'swap_day_off':
      return <RequestSwapDayOffForm {...common} />
    case 'consecutive_day_off':
      return <RequestConsecutiveDayOffForm allowsConsecDo {...common} />
    case 'transfer':
      return <RequestTransferForm {...common} />
  }
}
