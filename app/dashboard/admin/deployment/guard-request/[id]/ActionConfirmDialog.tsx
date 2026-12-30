'use client'

// app/dashboard/admin/deployment/guard-request/[id]/ActionConfirmDialog.tsx
//
// Four-mode confirm dialog:
//   - approve: simple confirm. For request_type === 'transfer', also
//     requires a destination via DetachmentPicker.
//   - flag:   required reason textarea + Send back for changes button.
//   - cancel: optional reason textarea + Cancel Request button.
//     Calls the shared cancelRequest from lib/guard-requests/actions.ts
//     (the same action the supervisor uses — Task 18).
//   - unflag: optional reason textarea + Return to Pending button. Calls
//     unflagRequest (admin counterpart of flagRequest) — returns the
//     request to pending. Reason handling mirrors 'cancel' exactly
//     (optional, same textarea/label/placeholder shape).
//
// Uses shadcn AlertDialog for the chrome, matching
// GuardRequestsRowActions.tsx on the supervisor side.

import { useEffect, useRef, useState, useTransition } from 'react'
import { LICENCE_REASON_MAX } from '@/lib/movements/licence-gate'
import { LICENCE_REASON_CONFIRM_LABEL, LICENCE_REASON_LABEL, LICENCE_REASON_PENDING_LABEL, LICENCE_REASON_TITLE } from '@/components/movements/LicenceReasonDialog'
import { approveRequest, flagRequest, unflagRequest } from '../actions'
import { cancelRequest } from '@/lib/guard-requests/actions'
import {
  QUEUE_ADVANCE_SETTLE_MS,
  STORE_CLOSED_CONFIRM_LABEL,
  STORE_CLOSED_PENDING_LABEL,
  STORE_CLOSED_TITLE,
  announceFollowUp,
  announceConfirmedRestore,
  announceStoreClosedRefusal,
} from '@/components/movements/StoreClosedRevertDialog'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import ReassignStorePicker, {
  REASSIGN_CONFIRM_LABEL,
  REASSIGN_DESCRIPTION,
  REASSIGN_LABEL,
  REASSIGN_PENDING_LABEL,
  REASSIGN_TITLE,
} from '@/components/movements/ReassignStorePicker'
import { revertRequestAndReassign } from '@/lib/guard-requests/revert-reassign-actions'
import { REVERT_REASSIGN_REJECTED_MESSAGE, announceRevertReassign } from '@/lib/guard-requests/revert-reassign-announce'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { TAP_MD } from '@/lib/ui/tap-target'
import { approvalSnapshotOf } from '@/lib/guard-requests/approval-snapshot'
import { dropRepeat, SOFT_DISABLED } from '@/lib/ui/soft-disabled'
import { cn } from '@/lib/utils'

type Request = {
  id: string
  request_type: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any
}

const REJECTED_TEXT = {
  approve: maybeDoneText('Approve', 'approved'),
  flag: maybeDoneText('Send back', 'sent back'),
  cancel: maybeDoneText('Cancel', 'cancelled'),
  unflag: maybeDoneText('Return to Pending', 'returned to Pending'),
} as const

export default function ActionConfirmDialog({
  action,
  request,
  onClose,
}: {
  action: 'approve' | 'flag' | 'cancel' | 'unflag'
  request: Request
  onClose: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [reason, setReason] = useState('')
  const [destinationId, setDestinationId] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // Cancelling an approved, materialized request puts the guard back on a store that has since closed: this SAME dialog
  // turns into the "restore without a store?" prompt (the shared copy) instead of opening a second one.
  const [restorePrompt, setRestorePrompt] = useState<string | null>(null)
  // The input boundary at the morph (R6-F1): the pressed button is the same DOM button that now means "Restore without a store", so
  // input that outlives the round trip (a second click, a second Enter, a held Enter) must not reach it. Focus moves to Cancel, both
  // buttons are aria-disabled (focusable, unlike `disabled`) for QUEUE_ADVANCE_SETTLE_MS, and a repeated Enter / Space / Escape never acts.
  const [settling, setSettling] = useState(false)
  // The expired-licence duty block (O8): the server refused and a Deployment editor may complete it with a reason. The sentence is the server's; the
  // retry re-runs the SAME call with the reason (and with the closed-store answer this dialog already holds, never a new one).
  const [licencePrompt, setLicencePrompt] = useState<string | null>(null)
  const [licenceReason, setLicenceReason] = useState('')
  // Which of the two prompts the server asked LAST: the one shown when both are set (either order is reachable: the store can close between two clicks).
  const [lastAsked, setLastAsked] = useState<'store' | 'licence' | null>(null)
  const licenceValid = licenceReason.trim().length > 0 && licenceReason.trim().length <= LICENCE_REASON_MAX
  // X2: from the restore prompt (a cancel only) the admin may instead pick an open store; the dialog's second step.
  const [reassigning, setReassigning] = useState(false)
  const [reassignTo, setReassignTo] = useState('')
  // The movement the FIRST refusal named (the one the prompts are about), kept for every retry and the reassign (R4-B1).
  const [movementId, setMovementId] = useState<string | undefined>(undefined)
  // The restore store that refusal named, kept the same way: a retry for a request that now restores elsewhere is refused (R1-B3).
  const [restoreDetId, setRestoreDetId] = useState<string | undefined>(undefined)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const focusedPrompt = useRef(false)
  useEffect(() => {
    if (!settling) return
    const t = setTimeout(() => setSettling(false), QUEUE_ADVANCE_SETTLE_MS)
    return () => clearTimeout(t)
  }, [settling])
  // Cancel is `disabled` while the request runs, so focus can only move once the round trip has ended; once per prompt.
  useEffect(() => {
    if (restorePrompt === null || isPending || focusedPrompt.current) return
    focusedPrompt.current = true
    cancelRef.current?.focus()
  }, [restorePrompt, isPending])

  const isTransfer = request.request_type === 'transfer'

  function onConfirm(skipLicence = false) {
    if (settling) return
    setError(null)
    startTransition(async () => {
      try {
        let result
        if (action === 'approve') {
          if (isTransfer && !destinationId) {
            setError('Destination detachment is required for Transfer approvals')
            return
          }
          result = await approveRequest({
            request_id: request.id,
            admin_assigned_detachment_id: isTransfer ? destinationId : null,
            // The RAW columns of the request row this dialog was opened on: the server refuses the approval if they changed since.
            expected: approvalSnapshotOf({ start_date: request.start_date, end_date: request.end_date, reason: request.reason }),
            ...(licencePrompt !== null && !skipLicence ? { licenceOverrideReason: licenceReason.trim() } : {}),
            ...(skipLicence ? { skipLicenceOverride: true } : {}),
          })
        } else if (action === 'flag') {
          if (!reason.trim()) {
            setError('A reason is required to send a request back for changes')
            return
          }
          result = await flagRequest({
            request_id: request.id,
            reason: reason.trim(),
          })
        } else if (action === 'cancel') {
          result = await cancelRequest({
            request_id: request.id,
            reason: reason.trim() === '' ? null : reason.trim(),
            ...(restorePrompt !== null ? { confirmClosedStore: true } : {}),
            ...(licencePrompt !== null ? { licenceOverrideReason: licenceReason.trim() } : {}),
            ...(movementId ? { expectedMovementId: movementId } : {}),
            ...(restoreDetId ? { expectedRestoreDetachmentId: restoreDetId } : {}),
          })
        } else {
          result = await unflagRequest({
            request_id: request.id,
            reason: reason.trim() === '' ? null : reason.trim(),
          })
        }

        // The server answered. None of these actions revalidates, so an ok repaints below (which also covers a refresh an earlier rejection left
        // owed); every returned refusal (the restore prompt, the store-closed refusal, an error) runs only a refresh that rejection owed.
        const owed = noteServerReached()
        if (!result.ok) {
          const info = 'storeClosed' in result ? result.storeClosed : undefined
          const lic = 'licenceBlocked' in result ? result.licenceBlocked : undefined
          if ('movementId' in result && result.movementId && !movementId) setMovementId(result.movementId)
          if ('restoreDetachmentId' in result && result.restoreDetachmentId && !restoreDetId) setRestoreDetId(result.restoreDetachmentId)
          if (lic?.canOverride && licencePrompt === null) {
            setLicencePrompt(result.error ?? '')
            setLastAsked('licence')
            if (owed) void safeRefresh()
            return
          }
          if (info?.canConfirm && restorePrompt === null) {
            setSettling(true)
            setRestorePrompt(result.error ?? '')
            setLastAsked('store')
            if (owed) void safeRefresh()
            return
          }
          if (info) {
            announceStoreClosedRefusal(result.error)
            onClose()
            if (owed) void safeRefresh()
            return
          }
          setError(result.error ?? 'Action failed')
          if (owed) void safeRefresh()
          return
        }
        const restored = { followUp: 'followUp' in result ? result.followUp : undefined, restoredWithoutStore: 'restoredWithoutStore' in result ? result.restoredWithoutStore : undefined }
        if (restorePrompt !== null) announceConfirmedRestore(restored, 'Request cancelled.')
        else announceFollowUp(restored.followUp, restored.restoredWithoutStore)
        onClose()
        void safeRefresh()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary, so a redirect just ends it (the action succeeded and navigation
        // is under way). Any other rejection: the change may have committed, so say so (fixed wording, inline as the dialog stays open),
        // one breadcrumb, one refresh (the page reads the request from props).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', `guard-request:${action}`)
        setError(actionFailureText(e, REJECTED_TEXT[action]))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  // Revert AND move the guard to the picked open store (one server action, two steps; its sentence is the toast).
  function onReassign() {
    if (settling || !reassignTo) return
    setError(null)
    startTransition(async () => {
      try {
        const r = await revertRequestAndReassign({
          request_id: request.id,
          kind: 'cancel',
          reason: reason.trim() === '' ? null : reason.trim(),
          detachmentId: reassignTo,
          // The reason the editor already typed (licence step first, then the store closed) rides both steps, so it is never asked twice.
          ...(licencePrompt !== null ? { licenceOverrideReason: licenceReason.trim() } : {}),
          ...(movementId ? { expectedMovementId: movementId } : {}),
          ...(restoreDetId ? { expectedRestoreDetachmentId: restoreDetId } : {}),
        })
        const owed = noteServerReached() // as in onConfirm: an ok repaints below, a refusal runs only a refresh an earlier rejection owed
        // #2435: the licence block refused step (a): an editor is asked for the reason (the same box the plain Restore uses; the picked store is
        // kept, so the next click retries the Reassign), anyone else reads the sentence below.
        if (!r.ok && r.licenceBlocked?.canOverride && licencePrompt === null) {
          setLicencePrompt(r.error)
          setLastAsked('licence')
          if (owed) void safeRefresh()
          return
        }
        if (announceRevertReassign(r)) {
          onClose()
          void safeRefresh()
        } else if (owed) void safeRefresh()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary, so a redirect just ends it (the action succeeded and navigation
        // is under way: same as the other in-transition catches). Any other rejection: the revert step may have committed and left the
        // guard without a store, so say so (the shared fixed wording, inline as this dialog stays open), one breadcrumb, one refresh.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-request:revert-reassign')
        setError(actionFailureText(e, REVERT_REASSIGN_REJECTED_MESSAGE))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  const titles = {
    approve: 'Approve this request?',
    flag: 'Send this request back for changes?',
    cancel: 'Cancel this request?',
    unflag: 'Return this request to Pending?',
  }
  const descriptions = {
    approve: isTransfer
      ? 'This will approve the transfer and record the destination. The guard’s move starts once the start date arrives: you can then use Start now or wait for the overnight job. Pick the destination detachment below.'
      : 'This will approve the request. Notifications will be sent to the subject guard and the filing supervisor.',
    flag:
      'The supervisor will see your reason and can edit + resubmit the request. A reason is required.',
    cancel:
      'This will mark the request as cancelled. If it was already approved and started as a movement, the movement will be rolled back and the guard goes back on duty, or keeps a status or store set after this request (a still-approved day-off or vacation that covers today, a newer transfer, or a later Movements-page entry). This action cannot be undone.',
    unflag:
      'This returns the request to Pending for review. The original flag reason stays visible in Remarks and the audit trail.',
  }
  // Whichever prompt was asked last is shown. A licence step that follows a confirmed store answer keeps restorePrompt for the retry; a store question that
  // follows the licence step is still unanswered (the retry that surfaced it did not send confirmClosedStore) and is shown before the next click can send it.
  const confirming = restorePrompt !== null && !(licencePrompt !== null && lastAsked === 'licence')
  const reassignStep = confirming && reassigning
  // The licence box opened by a refused Reassign: its confirm retries the Reassign (the picked store is still held), not the plain restore.
  const reassignRetry = !confirming && licencePrompt !== null && reassigning && reassignTo !== ''
  const confirmLabels = {
    approve: isPending ? 'Approving…' : 'Approve',
    flag: isPending ? 'Sending back…' : 'Send back for changes',
    cancel: isPending ? 'Cancelling…' : 'Cancel request',
    unflag: isPending ? 'Returning…' : 'Return to Pending',
  }

  return (
    <AlertDialog
      open
      onOpenChange={(next) => {
        if (!next && !isPending && !settling) onClose()
      }}
    >
      {/* Radix’s Escape listener skips a default-prevented event, so a held Escape neither dismisses nor leaks to an outer layer. */}
      {/* With a store picker inside, the dialog does not scroll: its list drops past the dialog's edge and would be cut off. */}
      <AlertDialogContent className={reassignStep || (action === 'approve' && isTransfer) ? 'max-h-none overflow-visible' : undefined} onEscapeKeyDown={(e) => { if (e.repeat) e.preventDefault() }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{reassignStep ? REASSIGN_TITLE : confirming ? STORE_CLOSED_TITLE : licencePrompt !== null ? LICENCE_REASON_TITLE : titles[action]}</AlertDialogTitle>
          <AlertDialogDescription>{reassignStep ? REASSIGN_DESCRIPTION : confirming ? restorePrompt : licencePrompt !== null ? licencePrompt : descriptions[action]}</AlertDialogDescription>
        </AlertDialogHeader>

        {action === 'approve' && isTransfer && (
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              Destination detachment <span className="text-rose-600">*</span>
            </label>
            <DetachmentPicker
              name="admin_assigned_detachment_id"
              defaultValue={destinationId}
              onChange={(d) => setDestinationId(d?.id ?? '')}
              searchOpts={{ activeOnly: true }}
              recentKey="transfer"
            />
          </div>
        )}

        {reassignStep && <ReassignStorePicker onPick={setReassignTo} />}

        {!confirming && (action === 'flag' || action === 'cancel' || action === 'unflag') && (
          <div className="space-y-1">
            <label htmlFor="action-reason" className="text-xs font-medium text-foreground">
              Reason{' '}
              {action === 'flag' ? (
                <span className="text-rose-600">*</span>
              ) : (
                <span className="text-muted-foreground font-normal">(optional)</span>
              )}
            </label>
            <textarea
              id="action-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              className={cn(TAP_MD, 'w-full rounded border-input text-base md:text-sm')}
              placeholder={
                action === 'flag'
                  ? 'Explain what needs revision (visible to the supervisor)…'
                  : 'Optional note for the audit log…'
              }
              disabled={isPending}
            />
          </div>
        )}

        {licencePrompt !== null && !confirming && (
          <div className="space-y-1">
            <label htmlFor="licence-override-reason" className="text-xs font-medium text-foreground">
              {LICENCE_REASON_LABEL} <span className="text-rose-600">*</span>
            </label>
            <textarea
              id="licence-override-reason"
              value={licenceReason}
              onChange={(e) => setLicenceReason(e.target.value)}
              rows={3}
              maxLength={LICENCE_REASON_MAX + 100}
              className={cn(TAP_MD, 'w-full rounded border-input text-base md:text-sm')}
              disabled={isPending}
            />
          </div>
        )}

        {error && <p className="text-xs text-rose-600">{error}</p>}

        <AlertDialogFooter>
          <AlertDialogCancel
            ref={cancelRef}
            disabled={isPending}
            aria-disabled={settling || undefined}
            // Radix closes through a composed onClick that skips itself when the event is default-prevented.
            onClick={settling ? (e) => e.preventDefault() : undefined}
            onKeyDown={dropRepeat}
            className={cn(TAP_MD, settling && SOFT_DISABLED)}
          >
            Cancel
          </AlertDialogCancel>
          {confirming && action === 'cancel' && (
            <AlertDialogAction
              variant="outline"
              disabled={isPending}
              aria-disabled={settling || undefined}
              onKeyDown={dropRepeat}
              className={cn(TAP_MD, settling && SOFT_DISABLED)}
              onClick={(e) => {
                e.preventDefault()
                if (settling) return
                if (reassigning) { setReassigning(false); setReassignTo('') } else setReassigning(true)
              }}
            >
              {reassigning ? 'Back' : REASSIGN_LABEL}
            </AlertDialogAction>
          )}
          {licencePrompt !== null && action === 'approve' && (
            <AlertDialogAction
              variant="outline"
              disabled={isPending}
              onKeyDown={dropRepeat}
              className={TAP_MD}
              onClick={(e) => { e.preventDefault(); onConfirm(true) }}
            >
              Approve without override
            </AlertDialogAction>
          )}
          <AlertDialogAction
            variant={action === 'cancel' && !confirming ? 'destructive' : 'default'}
            disabled={isPending || (reassignStep && !reassignTo) || (licencePrompt !== null && !confirming && !licenceValid)}
            aria-disabled={settling || undefined}
            onKeyDown={dropRepeat}
            className={cn(TAP_MD, settling && SOFT_DISABLED)}
            onClick={(e) => {
              e.preventDefault()
              if (reassignStep || reassignRetry) onReassign()
              else onConfirm()
            }}
          >
            {reassignStep
              ? (isPending ? REASSIGN_PENDING_LABEL : REASSIGN_CONFIRM_LABEL)
              : confirming ? (isPending ? STORE_CLOSED_PENDING_LABEL : STORE_CLOSED_CONFIRM_LABEL) : licencePrompt !== null ? (isPending ? LICENCE_REASON_PENDING_LABEL : LICENCE_REASON_CONFIRM_LABEL) : confirmLabels[action]}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
