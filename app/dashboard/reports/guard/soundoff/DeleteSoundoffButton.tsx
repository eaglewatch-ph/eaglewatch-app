'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { deleteGuardSoundoff } from './actions'

export default function DeleteSoundoffButton({ id }: { id: string }) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [open, setOpen] = useState(false)

  function runDelete() {
    start(async () => {
      try {
        // deleteGuardSoundoff never returns: success ends in redirect(?flash=deleted), a period-lock, closed-store-neighbour or other-site-neighbourhood refusal in redirect(?flash=soundoff_*),
        // which reaches this client as a NEXT_REDIRECT rejection.
        await deleteGuardSoundoff(id)
      } catch (e) {
        // Navigation is already under way (the list page shows its own flash): no toast.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-soundoff:delete')
        // Fixed wording, never the caught text (a production-redacted server throw, with its `digest`, reads the
        // same: it may have thrown after the write). The delete may have landed: refresh once so the list shows the truth.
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
        disabled={pending}
        onClick={() => setOpen(true)}
        className="inline-flex items-center min-h-11 px-1 text-xs text-red-600 hover:text-red-800 hover:underline disabled:opacity-50"
      >
        {pending ? 'Deleting…' : 'Delete'}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete this sound-off?"
        description="It moves to Trash — a super-admin can restore it."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={pending}
        onConfirm={runDelete}
      />
    </>
  )
}
