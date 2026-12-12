// The write-then-repaint runner the Travel and Address fix lists share: per-row busy marks (h21), one toast, one safe refresh per attempt.
'use client'

import { useCallback, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

/** `quiet`: a prompt (or another dialog) already took over and will tell the user, so the runner shows no toast of its own for this result. */
export type RowActionResult = { ok: boolean; error?: string; message?: string; quiet?: boolean }

/**
 * Per-ROW busy state: which action is in flight, keyed by guard id (value = the action), plus 'bulk' for the header button. A row's own buttons lock
 * while its write + repaint run, every other row stays clickable; the transition below only carries the repaint, and no control reads its `isPending`.
 * `breadcrumb` names the list in the `action.rejected` breadcrumb.
 */
export function useRowRunner(breadcrumb: string) {
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()
  const [busy, setBusy] = useState<Record<string, string>>({})
  // Which run owns each key's mark: a late clear (the refresh's `onRefreshed`, which a toast Retry / `online` retry can fire much later) removes only
  // ITS OWN mark, never a newer click's on the same row.
  const owner = useRef<Record<string, number>>({})
  const runSeq = useRef(0)
  const run = useCallback(async (key: string, action: string, fn: () => Promise<RowActionResult>) => {
    const token = ++runSeq.current
    owner.current[key] = token
    setBusy((prev) => ({ ...prev, [key]: action }))
    const clearMine = () => {
      if (owner.current[key] !== token) return
      delete owner.current[key]
      setBusy((prev) => {
        const { [key]: _drop, ...rest } = prev
        return rest
      })
    }
    let signedOut = false
    let redirecting = false
    try {
      const r = await fn()
      noteServerReached() // the repaint below covers any refresh an earlier failure still owed
      if (r.quiet) { /* shown elsewhere */ } else if (!r.ok) toast.error(r.error ?? 'Something went wrong.')
      else toast.success(r.message ?? 'Done.')
    } catch (e) {
      if (isNextRedirect(e)) {
        // A server action that redirect()ed: the page is navigating away. Nothing failed, so no toast, no breadcrumb, no repaint.
        redirecting = true
      } else {
        signedOut = isSignedOutRejection(e)
        addBreadcrumbLazy('action.rejected', breadcrumb)
        toast.error(actionFailureText(e, 'Update failed — check your connection and try again.'))
      }
    } finally {
      // The travel actions no longer revalidate, and some failures still write (a failed lookup records its precision/attempt), so repaint after every
      // attempt — one render per click. Also finally so an error path never strands the row's busy mark on its progress label until a reload. The write
      // runs outside any transition (h21); only the repaint goes through the safe refresh inside one (held until the refreshed rows land), so an
      // unreachable server skips it and says so instead of hard-reloading the page. The row stays busy until the refreshed rows land: `onRefreshed` runs
      // inside the transition, so the clear commits with them. Any other outcome (unreachable / skipped / cancelled, signed out, a throw) never reaches
      // onRefreshed, so the mark is cleared here.
      let result: Awaited<ReturnType<typeof safeRefresh>> | undefined
      try {
        if (signedOut || redirecting) { /* signed out or navigating away: nothing was written, and a re-read would redirect to /login */ } else result = await safeRefresh({ startTransition, onRefreshed: clearMine })
      } finally {
        if (result !== 'refreshed') clearMine()
      }
    }
  }, [safeRefresh, breadcrumb])
  return { busy, run, safeRefresh }
}
