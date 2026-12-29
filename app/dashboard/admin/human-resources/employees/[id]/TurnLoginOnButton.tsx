'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { turnLoginBackOn, type TurnLoginOnSeen } from '@/app/dashboard/admin/users/actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** "Turn login back on" for a returned employee whose login stayed off at rehire: confirm (naming the roles), then one database step. */
export default function TurnLoginOnButton({
  profileId,
  employeeId,
  email,
  seen,
  roleNames,
}: {
  profileId: string
  employeeId: string
  email: string
  /** What this page shows: a change since then is refused. */
  seen: TurnLoginOnSeen
  /** The roles the login will have, as shown in the confirmation. */
  roleNames: string
}) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function confirm() {
    startTransition(async () => {
      setError(null)
      try {
        const res = await turnLoginBackOn(profileId, employeeId, seen)
        noteServerReached() // the repaint below covers an owed refresh
        setOpen(false)
        // The refresh below can remove this button and its inline line, so a refusal is a toast too.
        if ('error' in res) {
          setError(res.error)
          toast.error(res.error)
        } else toast.success('Login turned back on.')
        await safeRefresh({ startTransition }) // on a refusal too: the page was stale
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'employee-profile:turn-login-on')
        setOpen(false)
        const failed = actionFailureText(e, maybeDoneText('Turning the login on', 'on'))
        setError(failed)
        toast.error(failed)
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <div className="mt-1.5">
      <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setOpen(true)} className={cn(TAP_MD)}>
        Turn login back on
      </Button>
      {error && <p role="alert" className="text-xs text-danger-fg mt-1">{error}</p>}
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Turn this login back on?"
        description={<><span className="break-all">{email}</span> will be able to sign in again. Roles: <strong>{roleNames}</strong>.</>}
        confirmLabel="Turn login on"
        pendingLabel="Turning on…"
        pending={pending}
        onConfirm={confirm}
      />
    </div>
  )
}
