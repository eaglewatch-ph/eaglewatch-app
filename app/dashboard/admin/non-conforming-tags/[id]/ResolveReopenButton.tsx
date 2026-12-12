'use client'

import { useState, useTransition } from 'react'
import { resolveNonConformingTag, reopenNonConformingTag } from '../actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface ResolveReopenButtonProps {
  id: string
  isResolved: boolean
  /**
   * Human-resources edit right (classification axis), computed server-side in
   * page.tsx. resolve/reopenNonConformingTag both pair
   * requireSectionEdit('human-resources'), so hiding this is server-backed.
   * Defaults to false so an unthreaded caller fails CLOSED.
   */
  canEdit?: boolean
}

export default function ResolveReopenButton({ id, isResolved, canEdit = false }: ResolveReopenButtonProps) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [err, setErr] = useState<string | null>(null)

  function onClick() {
    setErr(null)
    startTransition(async () => {
      let r: Awaited<ReturnType<typeof resolveNonConformingTag>>
      try {
        r = isResolved ? await reopenNonConformingTag(id) : await resolveNonConformingTag(id)
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no message, nothing to repaint
        addBreadcrumbLazy('action.rejected', 'nc-tag-detail:resolve-reopen')
        // The call itself rejected (network drop, deploy). It is a single update that may
        // have landed with only the response lost, so repaint once to show the truth (awaited
        // inside the transition: the button stays locked until the probed refresh is decided).
        setErr(actionFailureText(e, `${isResolved ? 'Reopen' : 'Resolve'} failed — check your connection and try again.`))
        if (!isSignedOutRejection(e)) await safeRefresh()
        return
      }
      // The action returned (ok or a returned error): the server answered. `owed`: an earlier rejected call may have landed.
      const owed = noteServerReached()
      if ('error' in r) {
        setErr(r.error)
        if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      } else await safeRefresh({ startTransition }) // awaited: the button stays locked until the refreshed page lands
    })
  }

  // Read-only still needs the STATE this button encoded — otherwise the header
  // loses the only place the page says whether the tag is resolved. Swap the
  // action for a static status chip (same words and tones as the list) rather than rendering nothing.
  if (!canEdit) {
    return (
      <div className="flex items-center">
        {isResolved
          ? <StatusChip tone="success">Resolved</StatusChip>
          : <StatusChip tone="warning">Open</StatusChip>}
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2">
      {/* Resolve and Reopen are reversible, so one tap and the same navy main action (no confirm, no amber / green fill). */}
      <Button type="button" onClick={onClick} disabled={isPending} className={TAP_MD}>
        {isPending ? 'Working…' : isResolved ? 'Reopen' : 'Resolve'}
      </Button>
      {err && <span className="text-xs text-danger-fg">{err}</span>}
    </div>
  )
}
