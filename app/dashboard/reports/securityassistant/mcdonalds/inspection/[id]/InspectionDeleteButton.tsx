'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { softDeleteInspections } from '@/app/dashboard/admin/reports-trash/actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

export default function InspectionDeleteButton({ id, label }: { id: string; label?: string }) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()

  function runDelete() {
    startDelete(async () => {
      try {
        const res = await softDeleteInspections([id])
        // The server answered: a returned refusal revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if (!res.ok) { if (owed) void safeRefresh(); toast.error(`Delete failed: ${res.error}`); return }
        if (res.count === 0) { if (owed) void safeRefresh(); toast.error('You do not have permission to delete this inspection.'); return }
        // Toast, then push. The action revalidates on success (reports-trash), which keeps Back/Forward
        // fresh on Next 16; the push is the only router call (no refresh).
        toast.success('Inspection moved to Trash')
        router.push(INSPECTION_LIST_PATH.mcdo)
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'mcdo-inspection:delete')
        // The call rejected, so the delete may have landed: refresh once so the page shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setOpen(false)
      }
    })
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={isDeleting}
        className={`px-3 py-1.5 text-xs font-medium text-red-700 border border-red-300 bg-white rounded-md hover:bg-red-50 disabled:opacity-50 inline-flex items-center ${TAP_ALWAYS}`}
      >
        {isDeleting ? 'Deleting…' : 'Delete'}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete this inspection${label ? ` (${label})` : ''}?`}
        description="It moves to Trash — a super-admin can restore it."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
    </>
  )
}
