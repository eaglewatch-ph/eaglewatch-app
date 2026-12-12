'use client'

import { useState, useTransition } from 'react'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const DELETE_REDACTED_TEXT =
  'Could not delete this employee — it may have linked records, or it was already removed or you no longer have access.'

interface DeleteButtonProps {
  action: () => void | Promise<void>
}

export default function DeleteButton({ action }: DeleteButtonProps) {
  const [open, setOpen] = useState(false)
  const [isPending, startTransition] = useTransition()

  function run() {
    startTransition(async () => {
      try {
        // deleteEmployee redirects to the list on success, which REJECTS here with a NEXT_REDIRECT
        // digest after the router has already navigated: nothing to toast (the page unmounts).
        await action()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'employee:delete')
        // A thrown server error is redacted in production: it keeps a `digest` and a boilerplate
        // message, so our own friendly text from deleteEmployee would never arrive. Show neutral wording.
        // Anything else is a client-side failure ("Failed to fetch", a stale action id): fixed text, never e.message.
        // Signed out gets its own note. No reload advice (house rule).
        const redacted = typeof (e as { digest?: unknown })?.digest === 'string'
        toast.error(actionFailureText(e, redacted ? DELETE_REDACTED_TEXT : failedText('Delete')))
      } finally {
        setOpen(false)
      }
    })
  }

  return (
    <>
      <button
        type="button"
        disabled={isPending}
        onClick={() => setOpen(true)}
        className={cn(TAP_MD, 'inline-flex items-center gap-2 rounded-md border border-red-300 bg-white px-3 py-2 text-sm font-medium text-red-600 hover:border-red-600 hover:bg-red-50 hover:text-red-700 disabled:opacity-50')}
      >
        <Trash2 aria-hidden className="size-4" />
        {isPending ? 'Deleting…' : 'Delete employee'}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete this employee?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isPending}
        onConfirm={run}
      />
    </>
  )
}
