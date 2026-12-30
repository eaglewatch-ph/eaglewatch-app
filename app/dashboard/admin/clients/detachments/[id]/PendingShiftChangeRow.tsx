'use client'

import { useState, useTransition } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { approveShiftChange, rejectShiftChange } from '@/app/dashboard/admin/master-lists/stores/duty-actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  id: string
  shiftLabel: string
  requesterName: string
  requestedAt: string
  oldRange: string
  newRange: string
  proofUrl: string | null
  /** Set when the requested window breaks the 12 h cap (a request filed before the cap): shown instead of letting Approve fail with a connection message. Reject stays available. */
  windowError?: string | null
  /** Affordance only — approveShiftChange/rejectShiftChange carry the real
   *  `requireSectionEdit('master-lists')` gate. False for an admin whose
   *  classification is read-only on master-lists. */
  canEdit?: boolean
}

export default function PendingShiftChangeRow({
  id,
  shiftLabel,
  requesterName,
  requestedAt,
  oldRange,
  newRange,
  proofUrl,
  windowError = null,
  canEdit = true,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [showReject, setShowReject] = useState(false)
  const [notes, setNotes] = useState('')

  function approve() {
    setError(null)
    startTransition(async () => {
      try {
        await approveShiftChange(id)
        // The server answered, and approveShiftChange revalidates the detachment page on every ok path (it throws otherwise): that revalidate is the
        // one repaint owner (h21), and it also covers a refresh an earlier rejection left owed. No client refresh here.
        noteServerReached()
      } catch (err) {
        if (isNextRedirect(err)) return // navigating away — no message
        addBreadcrumbLazy('action.rejected', 'detachments:approve-shift-change')
        // The call itself rejected: the approval may have landed with only the response lost. Refresh once — the
        // row comes from the page's pending list, so it drops out if the approval landed and stays if not.
        setError(actionFailureText(err, maybeDoneText('Approve', 'approved')))
        if (!isSignedOutRejection(err)) await safeRefresh() // awaited inside the transition: `isPending` locks the buttons until it settles
      }
    })
  }

  function reject() {
    setError(null)
    startTransition(async () => {
      try {
        await rejectShiftChange(id, notes.trim() || null)
        noteServerReached() // as in approve(): rejectShiftChange revalidates on its ok path, so no client refresh
      } catch (err) {
        if (isNextRedirect(err)) return // navigating away — no message
        addBreadcrumbLazy('action.rejected', 'detachments:reject-shift-change')
        // As approve(): the rejection may have landed — refresh once so the pending list shows the truth.
        setError(actionFailureText(err, maybeDoneText('Reject', 'rejected')))
        if (!isSignedOutRejection(err)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }) // the rejection note typed above stays on screen
      }
    })
  }

  return (
    <li className="px-4 py-3 space-y-2">
      <div className="flex items-baseline justify-between gap-3 flex-wrap">
        <div>
          <p className="text-sm font-medium text-gray-900">{shiftLabel}</p>
          <p className="text-xs text-gray-700">
            <span className="font-mono">{oldRange}</span>
            <span className="mx-1.5 text-gray-400">→</span>
            <span className="font-mono font-semibold text-gray-900">{newRange}</span>
          </p>
        </div>
        <p className="text-xs text-gray-600 whitespace-nowrap">
          {requesterName} · <PhtDateTime value={requestedAt} preset="medium" />
        </p>
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        {proofUrl ? (
          <a
            href={proofUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-blue-700 hover:text-blue-900 hover:underline')}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
            </svg>
            View proof
          </a>
        ) : (
          <span className="text-xs text-muted-foreground">No photo</span>
        )}
        {canEdit && (
          <>
            <button
              type="button"
              onClick={approve}
              disabled={isPending || !!windowError}
              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs px-3 py-1.5 rounded-md bg-green-600 text-white font-medium hover:bg-green-700 disabled:opacity-50')}
            >
              {isPending ? '…' : 'Approve'}
            </button>
            <button
              type="button"
              onClick={() => setShowReject((v) => !v)}
              disabled={isPending}
              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs px-3 py-1.5 rounded-md bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50')}
            >
              Reject
            </button>
          </>
        )}
      </div>

      {canEdit && showReject && (
        <div className="bg-white border border-gray-200 rounded-md p-2 space-y-2">
          <textarea
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Reason (optional, shown to the SA)"
            className={cn(TAP_MD, 'w-full text-base md:text-xs border border-gray-200 rounded px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-red-400')}
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={reject}
              disabled={isPending}
              className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded-md bg-red-600 text-white font-medium hover:bg-red-700 disabled:opacity-50')}
            >
              {isPending ? 'Rejecting…' : 'Confirm reject'}
            </button>
            <button
              type="button"
              onClick={() => setShowReject(false)}
              disabled={isPending}
              className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded-md text-gray-600 hover:bg-gray-100 disabled:opacity-50')}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {windowError && (
        <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">{windowError} - this request cannot be approved; reject it.</p>
      )}

      {error && (
        <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">{error}</p>
      )}
    </li>
  )
}
