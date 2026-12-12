// Per-row "Mark inactive" button rendered next to active announcement
// rows on /dashboard/admin/owner-announcements.
//
// Client-only island. The page itself is a Server Component; this
// handles the in-flight UI + error surfacing for the server action.
//
// RLS gates the underlying UPDATE (owner_announcements_write_super_admin),
// so even if a non-super_admin somehow rendered this button (they can't —
// the parent page already 403s), the action would return a permission
// error rather than mutate.

'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { deactivateOwnerAnnouncement } from '@/lib/dashboard/actions/owner-announcement'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  id: string
}

export default function DeactivateButton({ id }: Props) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)

  // Deactivating the banner is a visible-to-everyone change, so it asks first.
  function onClick() {
    setError(null)
    setOpen(true)
  }

  function run() {
    startTransition(async () => {
      try {
        const result = await deactivateOwnerAnnouncement(id)
        // The action returned (ok or a returned error): the server answered. `owed`: an earlier rejected call may have landed.
        const owed = noteServerReached()
        if ('error' in result) {
          setError(result.error)
          toast.error(result.error)
          if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
          return
        }
        toast.success('Announcement marked inactive')
        // The action revalidated this route (and /dashboard/admin): that re-render IS the repaint, and it covers an owed refresh (noteServerReached
        // above). No refresh on top of it (h21).
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'owner-announcement:deactivate')
        // Fixed text, never e.message ("Failed to fetch", a stale action id). The update may have landed
        // before the connection dropped, so re-read the page.
        const msg = actionFailureText(e, 'Mark inactive failed — check your connection and try again. It may already be inactive.')
        setError(msg)
        toast.error(msg)
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the button stays locked until the probed refresh is decided
      } finally {
        setOpen(false)
      }
    })
  }

  return (
    <span className="flex items-center gap-2">
      {error && <span className="text-xs text-red-600">{error}</span>}
      <button
        type="button"
        onClick={onClick}
        disabled={pending}
        className={cn(TAP_MD, 'text-xs px-2 py-1 rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed')}
      >
        {pending ? 'Deactivating…' : 'Mark inactive'}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Mark this announcement inactive?"
        description="It will stop showing as the dashboard banner immediately."
        confirmLabel="Deactivate"
        pendingLabel="Deactivating…"
        pending={pending}
        onConfirm={run}
      />
    </span>
  )
}
