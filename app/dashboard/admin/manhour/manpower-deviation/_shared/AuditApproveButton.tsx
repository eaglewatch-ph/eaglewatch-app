// app/dashboard/admin/manhour/manpower-deviation/_shared/AuditApproveButton.tsx
//
// Renders a button that opens AuditApproveDialog. Only rendered by parent
// when isAdmin === true && row.status === 'denied'; parent controls visibility.
//
// A `stale: true` answer (the row is no longer denied: someone else changed it) repaints the page even when nothing was owed, on both
// paths (the optimistic runner does it under the queue shell; the fallback calls the probed safe refresh). Inside UrgentDetailSheet the
// sheet's own copy of the row is re-read too (useDetailRefetch): 'decided' after a success, 'stale' on a stale answer.

'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import AuditApproveDialog from '../AuditApproveDialog'
import { useQueueOptimistic } from '@/components/admin/queue-page/QueueOptimisticContext'
import { useDetailRefetch } from './detail-refetch'

type Props = {
  rowId: string
  label: string
  onSubmit: (rowId: string, auditReason: string) => Promise<{ error?: string; stale?: true }>
}

export default function AuditApproveButton({ rowId, label, onSubmit }: Props) {
  const [open, setOpen] = useState(false)
  const safeRefresh = useSafeRefresh()
  const optimistic = useQueueOptimistic()
  const detailRefetch = useDetailRefetch()
  const submit = (id: string, auditReason: string) => {
    if (optimistic) {
      return optimistic
        .runOptimistic({ rowId: id, to: 'audited_approved' }, () => onSubmit(id, auditReason))
        .then((r) => {
          if (r.ok) detailRefetch?.('decided')
          else if (r.stale) detailRefetch?.('stale') // the runner already repainted the page
          return r.ok ? {} : { error: r.error }
        })
    }
    // No provider (AllStreamsDashboard): the audit actions no longer
    // revalidatePath, so refresh here on success — the runner above does it
    // for the queue shell.
    return onSubmit(id, auditReason).then((r) => {
      // The server answered. ok repaints through the probe (after the result); a stale answer repaints too (the row changed under us); any
      // other returned error runs only a refresh an earlier rejected call left owed.
      const refreshOwed = noteServerReached()
      if (!r.error || r.stale || refreshOwed) void safeRefresh()
      if (!r.error) detailRefetch?.('decided')
      // A stale answer the sheet did not take (no sheet, or it was closed): the repaint drops the row, so the message outlives it as a toast.
      else if (r.stale && !detailRefetch?.('stale') && r.error) toast.error(r.error, { duration: 5000 })
      return r
    }, (e: unknown) => {
      // Rejected: the dialog shows its own fixed text; the audit approval may have landed, so repaint once (probed) and let it handle the error.
      if (!isNextRedirect(e) && !isSignedOutRejection(e)) void safeRefresh()
      throw e
    })
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="bg-blue-600 text-white px-3 py-1.5 rounded text-sm font-medium hover:bg-blue-700 min-h-[44px]"
      >
        Audit & Approve
      </button>
      <AuditApproveDialog
        open={open}
        rowId={open ? rowId : null}
        label={label}
        onSubmit={submit}
        onClose={() => setOpen(false)}
      />
    </>
  )
}
