'use client'

import { useState, useTransition } from 'react'
import { reviewSAPayroll, sendBackSAPayroll, deleteSAPayroll } from '../actions'
import { cn } from '@/lib/utils'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  payrollDmcId: string
  status: 'pending' | 'approved' | 'denied'
  reviewerNotes: string | null
  submittedAt: string | null
  canReview: boolean
  canDelete: boolean
  /** Day-review lock (UI mirror of the server check): days still to review by this approver, or unverifiable (fail closed). Absent = no lock. */
  daysToReview?: { remaining: number } | { unavailable: true } | null
}

export default function ReviewPanel({ payrollDmcId, status, reviewerNotes, submittedAt, canReview, canDelete, daysToReview }: Props) {
  const [notes, setNotes] = useState(reviewerNotes ?? '')
  const [msg, setMsg] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // Which irreversible action is awaiting confirmation (AlertDialog, not window.confirm).
  const [confirming, setConfirming] = useState<null | 'sendBack' | 'delete'>(null)

  const isSubmitted = status === 'pending' && !!submittedAt

  function handleReview(decision: 'approved' | 'denied') {
    startTransition(async () => {
      const res = await reviewSAPayroll(payrollDmcId, decision, notes || undefined)
      setMsg(res.error ?? (decision === 'approved' ? 'Approved.' : 'Denied.'))
    })
  }

  function handleSendBack() {
    startTransition(async () => {
      const res = await sendBackSAPayroll(payrollDmcId, notes || undefined)
      setMsg(res.error ?? 'Sent back to SA for re-editing.')
    })
  }

  function handleDelete() {
    startTransition(async () => {
      const res = await deleteSAPayroll(payrollDmcId)
      if (res.error) setMsg(res.error)
      // on success, server action redirects to list
    })
  }

  const dayLock =
    !daysToReview ? null
      : 'unavailable' in daysToReview ? "Day reviews couldn't be checked — reload the page."
        : daysToReview.remaining > 0 ? `Review ${daysToReview.remaining} more day${daysToReview.remaining === 1 ? '' : 's'} to approve`
          : null

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
      <h2 className="text-sm font-semibold text-gray-900 uppercase tracking-wide">Review</h2>

      {status === 'approved' && (
        <div className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900">
          <strong>Approved.</strong>
          {reviewerNotes && <div className="mt-1 text-xs opacity-90">Notes: {reviewerNotes}</div>}
        </div>
      )}
      {status === 'denied' && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
          <strong>Denied.</strong>
          {reviewerNotes && <div className="mt-1 text-xs opacity-90">Notes: {reviewerNotes}</div>}
        </div>
      )}
      {status === 'pending' && !submittedAt && (
        <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700">
          Draft — the SA has not submitted this for approval yet.
        </div>
      )}

      {canReview && (
      <textarea
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        placeholder="Reviewer notes (required when denying or sending back; optional otherwise)"
        rows={3}
        className={cn('w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_MD)}
      />
      )}
      {!canReview && (
        <p className="text-xs text-gray-500">
          Only an admin with SA payroll edit access can approve, deny or send back a DMC — and never their own.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {canReview && isSubmitted && (
          <>
            <button
              onClick={() => handleReview('approved')}
              disabled={isPending || !!dayLock}
              aria-describedby={dayLock ? 'day-lock-reason' : undefined}
              className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-green-600 text-white hover:bg-green-700 disabled:opacity-50', TAP_MD)}
            >
              Approve
            </button>
            <button
              onClick={() => handleReview('denied')}
              disabled={isPending}
              className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50', TAP_MD)}
            >
              Deny
            </button>
            <button
              onClick={() => setConfirming('sendBack')}
              disabled={isPending}
              className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50', TAP_MD)}
            >
              Send back for re-editing
            </button>
          </>
        )}
        {canReview && status === 'approved' && (
          <button
            onClick={() => setConfirming('sendBack')}
            disabled={isPending}
            className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50', TAP_MD)}
          >
            Re-open for editing
          </button>
        )}
        {canReview && status === 'denied' && (
          <button
            onClick={() => setConfirming('sendBack')}
            disabled={isPending}
            className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50', TAP_MD)}
          >
            Send back for re-editing
          </button>
        )}
        {canDelete && (
          <button
            onClick={() => setConfirming('delete')}
            disabled={isPending}
            className={cn('ml-auto text-sm rounded-lg px-4 py-2 font-medium border border-red-300 text-red-700 hover:bg-red-50 disabled:opacity-50', TAP_MD)}
          >
            Delete DMC
          </button>
        )}
      </div>
      {canReview && isSubmitted && dayLock && <p id="day-lock-reason" className="text-xs text-amber-800">{dayLock}</p>}
      {msg && <p className="text-xs text-gray-600">{msg}</p>}

      <ConfirmActionDialog
        open={confirming === 'sendBack'}
        onOpenChange={(o) => { if (!o) setConfirming(null) }}
        title="Send this DMC back?"
        description="Send this DMC back to the SA for re-editing? They will be able to modify cells again and re-submit."
        confirmLabel="Send back"
        onConfirm={() => { setConfirming(null); handleSendBack() }}
      />
      <ConfirmActionDialog
        open={confirming === 'delete'}
        onOpenChange={(o) => { if (!o) setConfirming(null) }}
        title="Delete this DMC?"
        description="Delete this DMC permanently? All cell overrides attached to it will be removed."
        confirmLabel="Delete"
        onConfirm={() => { setConfirming(null); handleDelete() }}
      />
    </div>
  )
}
