'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { deleteMovementReport } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// Admin Delete control with a confirmation prompt. Used in:
//   - Records table Actions column
//   - /[id] detail page
// isSuperAdmin must be passed from the server component parent (via
// getAdminAccess()). When false the button renders null — non-super-admins
// must not see it because deleteMovementReport now requires super-admin.
export default function DeleteMovementButton({
  id,
  guardName,
  movementLabel,
  size = 'sm',
  redirectTo,
  isSuperAdmin,
}: {
  id: string
  guardName?: string | null
  movementLabel?: string | null
  size?: 'xs' | 'sm' | 'md'
  // Optional path to navigate to on success — used on the detail page so the
  // user lands back at the records list after the row is gone.
  redirectTo?: string
  isSuperAdmin: boolean
}) {
  // Hooks must run unconditionally (rules-of-hooks) — gate AFTER them.
  const [pending, start] = useTransition()
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)

  if (!isSuperAdmin) return null

  const subject = `${movementLabel ?? 'movement'}${guardName ? ` for ${guardName}` : ''}`

  function runDelete() {
    start(async () => {
      try {
        let res: Awaited<ReturnType<typeof deleteMovementReport>>
        try {
          // With redirectTo the push is the only router call, so the action revalidates to keep
          // Back/Forward fresh; without it we safeRefresh() and the action must not (one render).
          res = redirectTo ? await deleteMovementReport(id, { revalidate: true }) : await deleteMovementReport(id)
        } catch (e) {
          // A redirect from the action means navigation is already under way: stay quiet.
          if (isNextRedirect(e)) return
          addBreadcrumbLazy('action.rejected', 'movement:delete')
          // The call itself rejected (network drop, deploy, server crash). The delete may
          // have landed with only the response lost, so repaint once — but do not push.
          toast.error(actionFailureText(e, 'Delete failed — check your connection and try again.'))
          if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the confirm dialog stays locked until the refresh is decided
          return
        }
        // The server answered (ok or a returned error): settle any connection-lost state; true when an earlier rejected/unreachable attempt still owes a refresh.
        const owed = noteServerReached()
        if (!res.ok) {
          // An uncertain result's text already says the outcome is unknown: no "Delete failed:" prefix on it.
          toast.error(res.uncertain ? res.error : `Delete failed: ${res.error}`)
          // Outcome unknown (lost response) or a refresh still owed: the delete may have committed, so repaint once — but do not push.
          if (owed || res.uncertain) await safeRefresh() // held inside the transition: the confirm dialog stays locked until the refresh is decided
          return
        }
        toast.success('Movement report deleted')
        if (redirectTo) router.push(redirectTo)
        else await safeRefresh({ startTransition: start }) // held inside the transition: the confirm dialog stays locked until the refreshed rows land
      } finally {
        setOpen(false)
      }
    })
  }

  const cls =
    size === 'md'
      ? 'inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50'
      : size === 'xs'
        ? 'text-[10px] text-red-500 hover:text-red-700 hover:underline disabled:opacity-50'
        : 'text-xs text-red-600 hover:text-red-800 hover:underline disabled:opacity-50'

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} disabled={pending} className={cn(cls, TAP_MD)}>
        {pending ? 'Deleting…' : 'Delete'}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete this ${subject}?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={pending}
        onConfirm={runDelete}
      />
    </>
  )
}
