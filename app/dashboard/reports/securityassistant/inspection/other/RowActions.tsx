'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { deleteOtherActivity } from './actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function RowActions({ id }: { id: string }) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [pending, startTransition] = useTransition()

  // Confirmed delete. `pending` stays true across the awaited action, so Confirm
  // / Cancel are disabled and a second click cannot re-fire. The action
  // revalidates the list itself, so the success path needs no router.refresh().
  function runDelete() {
    startTransition(async () => {
      try {
        const result = await deleteOtherActivity(id)
        // The server answered: a returned refusal revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if (result.error) { if (owed) void safeRefresh(); toast.error(result.error); return }
        toast.success('Activity deleted')
      } catch (e) {
        // A signed-out session redirects to /login: the router is already navigating.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'other-activity:delete')
        // The call rejected, so the delete may have landed (and the action's own revalidate never reached us):
        // refresh once so the server-rendered list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setOpen(false)
      }
    })
  }

  return (
    <div className="flex items-center justify-center gap-3">
      {/* Both controls sit in the Action cell of a table that is the page's ONLY
          layout at every width, so a phone really does tap them. `TAP_MD` floors
          them below `md` and reverts above it, which is the whole trade: measured
          WebKit@390 (`e2e/tap-targets/density-exemption-probe.mjs`) 15.98 → 44px
          each, byte-identical 15.98px at 1024, table scrollWidth unchanged.
          The anchor needs `flex items-center` and the button does not — a
          `<button>`'s UA box already centres its label (#1039), where an anchor
          blockified by this flex row would top-align it. */}
      <Link
        href={`/dashboard/reports/securityassistant/inspection/other/${id}/edit`}
        className={`flex items-center text-xs text-blue-600 hover:underline ${TAP_MD}`}
      >
        Edit
      </Link>
      <button
        onClick={() => setOpen(true)}
        disabled={pending}
        className={`text-xs text-red-600 hover:underline disabled:opacity-40 ${TAP_MD}`}
      >
        {pending ? '…' : 'Delete'}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete this activity?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={pending}
        onConfirm={runDelete}
      />
    </div>
  )
}
