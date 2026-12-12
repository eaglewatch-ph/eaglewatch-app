'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { mergeSplitSaDuty } from '../actions'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** Admin-only: fold this duty back into the one before it (see mergeSplitSaDuty). */
export default function MergeDutyButton({ startId, summary }: { startId: string; summary: string }) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [pending, startTransition] = useTransition()

  function run() {
    startTransition(async () => {
      try {
        const res = await mergeSplitSaDuty(startId)
        // The server answered: a returned error revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if (!('ok' in res) || !res.ok) {
          if (owed) void safeRefresh()
          toast.error('error' in res ? res.error : 'Could not merge these duties.')
          return
        }
        toast.success('Merged into one duty — the extra sound-offs are in Trash.', {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push('/dashboard/admin/reports-trash?tab=soundoff') },
        })
        // This Start is now in Trash, so its detail page would 404.
        router.push('/dashboard/reports/securityassistant/soundoff')
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'sa-soundoff:merge-duty')
        // The call rejected, so the merge may have landed: refresh once so the page shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Merge', 'merged')))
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
        disabled={pending}
        className={cn('inline-flex items-center border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-sm font-medium px-4 py-1.5 rounded-lg transition-colors disabled:opacity-50', TAP_ALWAYS)}
      >
        Merge with previous duty
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Merge into one duty?"
        description={summary}
        confirmLabel="Merge"
        pendingLabel="Merging…"
        pending={pending}
        onConfirm={run}
      />
    </>
  )
}
