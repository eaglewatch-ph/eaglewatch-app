'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { markAllRead } from '@/lib/notifications/inbox-read-actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function MarkAllReadButton() {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()

  function handleClick() {
    startTransition(async () => {
      try {
        await markAllRead()
        noteServerReached() // the server answered; the repaint below covers an owed refresh too
        await safeRefresh({ startTransition }) // awaited: the button stays locked until the refreshed rows land
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'admin-inbox:mark-all-read')
        toast.error(actionFailureText(e, maybeDoneText('Mark all read', 'done')))
        // Some rows may already be read: one probed repaint, inside the transition so the button stays locked until it is decided.
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <button
      type="button"
      disabled={isPending}
      onClick={handleClick}
      className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50')}
    >
      {isPending ? 'Marking…' : 'Mark all read'}
    </button>
  )
}
