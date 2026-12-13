'use client'

import { useState, useTransition } from 'react'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const DELETE_REDACTED_TEXT =
  'Could not delete this employee — it may have linked records, or it was already removed or you no longer have access.'

interface DeleteButtonProps {
  action: () => void | Promise<void>
  /** The person's name, so the confirm says who is about to be deleted. A plain string across the server boundary. */
  name: string | null
}

/** "Delete <name>?", so the confirm names the person; a record with no name falls back to the generic wording. */
function deleteTitle(name: string | null): string {
  return `Delete ${name?.trim() || 'this employee'}?`
}

export default function DeleteButton({ action, name }: DeleteButtonProps) {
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
      <Button
        type="button"
        variant="outline"
        disabled={isPending}
        onClick={() => setOpen(true)}
        className={cn(TAP_MD, 'text-danger-fg hover:text-danger-fg')}
      >
        <Trash2 aria-hidden className="size-4" />
        {isPending ? 'Deleting…' : 'Delete employee'}
      </Button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title={deleteTitle(name)}
        description="Their employee record is removed. This cannot be undone."
        confirmVariant="destructive"
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isPending}
        onConfirm={run}
      />
    </>
  )
}
