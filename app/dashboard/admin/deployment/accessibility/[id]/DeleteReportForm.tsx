'use client'

import { startTransition, useActionState, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { deleteAccessibilityReport } from '../actions'
import { actionFailureText } from '@/lib/ui/failure-text'

export default function DeleteReportForm({ id }: { id: string }) {
  // A server action that calls redirect() REJECTS on the client once the router has committed the
  // navigation. Success therefore arrives as a NEXT_REDIRECT rejection: rethrow it so React hands
  // it to the RedirectBoundary (the only place that does). Any other rejection becomes `{ error }`.
  const [state, formAction, isPending] = useActionState(
    async (prev: { error?: string }, fd: FormData): Promise<{ error?: string }> => {
      try {
        return await deleteAccessibilityReport(prev, fd)
      } catch (e) {
        if (isNextRedirect(e)) throw e
        return { error: actionFailureText(e, 'Delete failed — reload and try again') }
      }
    },
    {},
  )
  const [open, setOpen] = useState(false)

  // Any returned error (the action's own or the wrapper's) closes the dialog and is toasted; the
  // inline message below stays. Each failure is a fresh state object, so a repeat error re-fires.
  useEffect(() => {
    if (state?.error) {
      setOpen(false)
      toast.error(state.error)
    }
  }, [state])

  function run() {
    const fd = new FormData()
    fd.set('id', id)
    startTransition(() => formAction(fd))
  }

  return (
    <span className="flex flex-col gap-1 md:flex-row md:items-center">
      <Button
        type="button"
        variant="outline"
        disabled={isPending}
        onClick={() => setOpen(true)}
        className={cn(TAP_MD, 'border-red-300 text-red-700 hover:bg-red-50 hover:text-red-700')}
      >
        {isPending ? 'Deleting…' : 'Delete'}
      </Button>
      {state?.error && <span className="text-xs text-red-700 md:ml-2">{state.error}</span>}
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete this accessibility report?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isPending}
        onConfirm={run}
      />
    </span>
  )
}
