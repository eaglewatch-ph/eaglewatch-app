'use client'

// One action runner for the McDo UIR Stats cards: row/card busy key, a toast per result, and for a REJECTED call (network drop,
// deploy) a fixed retry sentence, an `action.rejected` breadcrumb and ONE refresh. Actions revalidate on success (h21), so a
// success never refreshes from here, except an ok from an action that revalidates nothing (`{ revalidates: false }`, e.g. a test send): it
// still owes the refresh an earlier rejected call left behind (safe-refresh's contract for an ok that wrote and revalidated nothing).
import { useState } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

type Res<T> = { ok: true; data: T } | { error: string }

export function useRunner(verb: string, done: string, breadcrumb: string) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState<string | null>(null)
  async function run<T>(
    key: string,
    call: () => Promise<Res<T>>,
    success: string | ((data: T) => string),
    opts: { revalidates?: boolean } = {},
  ): Promise<{ ok: true; data: T } | null> {
    setBusy(key)
    try {
      const res = await call()
      // A returned result proves the server answered; a refresh owed from an earlier rejection still has to run after a returned error (h34).
      const owed = noteServerReached()
      if ('error' in res) {
        if (owed) void safeRefresh()
        toast.error(res.error)
        return null
      }
      if (owed && opts.revalidates === false) void safeRefresh()
      toast.success(typeof success === 'function' ? success(res.data) : success)
      return res
    } catch (e) {
      addBreadcrumbLazy('action.rejected', breadcrumb)
      toast.error(actionFailureText(e, maybeDoneText(verb, done)))
      if (!isSignedOutRejection(e)) void safeRefresh()
      return null
    } finally {
      setBusy(null)
    }
  }
  return { busy, run }
}
