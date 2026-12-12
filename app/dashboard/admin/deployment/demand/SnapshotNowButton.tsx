'use client'
import { useState, useTransition } from 'react'
import { snapshotNow } from './actions'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function SnapshotNowButton({
  disabled = false,
  disabledReason,
}: {
  /** The page only offers the button for today, so it leaves this off. */
  disabled?: boolean
  /** Set when the viewer may not write the deployment section (classification
   *  axis). Disables the button on top of the !isToday rule and explains why —
   *  snapshotNow is gated on requireSectionEdit('deployment'), so without this
   *  the button renders live and fails on click. */
  disabledReason?: string
}) {
  const [msg, setMsg] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const blocked = disabled || !!disabledReason

  function onClick() {
    if (blocked) return
    setMsg(null)
    startTransition(async () => {
      try {
        const res = await snapshotNow()
        // The server answered. The ok path repaints below; a returned error writes nothing, so only a refresh an earlier rejected click owed runs.
        const owed = noteServerReached()
        if ('error' in res) {
          setMsg(res.error)
          if (owed) await safeRefresh({ startTransition })
        }
        else {
          setMsg(`Snapshot updated (${res.rowsWritten} rows).`)
          await safeRefresh({ startTransition })
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'demand:snapshot-now')
        // Rejected (network drop / deploy / crash) — the snapshot may have run, and
        // snapshotNow no longer revalidates: repaint once, through the safe refresh inside the transition
        // (an unreachable server skips it and says so instead of hard-reloading the page).
        setMsg(actionFailureText(e, 'Snapshot failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
      }
    })
  }

  return (
    <div className="flex flex-col gap-2 md:flex-row md:items-center">
      <Button
        type="button"
        disabled={blocked || isPending}
        onClick={onClick}
        title={disabledReason}
        className={TAP_MD}
      >
        {isPending ? 'Snapshotting…' : 'Snapshot now'}
      </Button>
      {disabledReason && <span className="text-xs text-muted-foreground italic">{disabledReason}</span>}
      {msg && <span className="text-xs text-muted-foreground">{msg}</span>}
    </div>
  )
}
