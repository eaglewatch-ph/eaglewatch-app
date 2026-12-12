// app/dashboard/admin/deployment/expiring-files/overview/RebuildMonthListButton.tsx
'use client'

// "Rebuild the list" beside the standing note for a month whose saved list could not be saved (#2048). Editors only (the parent decides; the action
// re-checks). The outcome is toasted from the action result, which already revalidated the page, so a successful run needs no refresh of its own; a
// returned error revalidated nothing, so an owed recovery refresh runs once (h21 / h34).

import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { monthYearLabel } from '@/lib/doc201/expired-history'
import { monthListRebuildText } from '@/lib/doc201/month-list-rebuild'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { rebuildMonthList } from './month-list-actions'

const RETRY_TEXT = 'Could not rebuild the list — check your connection and try again.'

export default function RebuildMonthListButton({ month }: { month: string }) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  async function run() {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      const res = await rebuildMonthList(month)
      const owed = noteServerReached()
      if (!res.ok) {
        toast.error(res.error)
        if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      } else if (res.result === 'rebuilt') {
        toast.success(monthListRebuildText(res.result, monthYearLabel(month)))
      } else {
        toast.warning(monthListRebuildText(res.result, monthYearLabel(month)))
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'expired-history:rebuild-month-list')
      toast.error(actionFailureText(e, RETRY_TEXT)) // fixed text, never the exception text (h34)
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={run}
      disabled={busy}
      className={cn(TAP_MD, 'px-2.5 py-1 text-xs')}
    >
      {busy ? 'Rebuilding…' : 'Rebuild the list'}
    </Button>
  )
}
