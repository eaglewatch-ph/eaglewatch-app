'use client'

// How a write to supervisor records treats its answer: a returned error is shown and what was typed stays; `reread` (or a
// call that never answered) reloads the page once behind it.

import { useState, useTransition } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

/** A refused write. `reread`: what is on screen may no longer be what is saved. */
export type WriteFailure = { error: string; reread?: true }

const UNCONFIRMED_TEXT = 'Could not confirm that it was saved. Check the list before trying again.'

export function useRecordWrite() {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  /** `unconfirmed` is shown when the call got no answer. */
  function write<T extends object>(call: () => Promise<T | WriteFailure>, onSaved: (result: T) => void, unconfirmed = UNCONFIRMED_TEXT) {
    setError(null)
    startTransition(async () => {
      let result: T | WriteFailure
      try {
        result = await call()
      } catch (e) {
        if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT')) throw e
        addBreadcrumbLazy('action.rejected', 'supervisor-records:write')
        setError(actionFailureText(e, unconfirmed))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      const refreshOwed = noteServerReached()
      if ('error' in result) {
        setError(result.error)
        if (result.reread || refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      if (refreshOwed) void safeRefresh()
      onSaved(result)
    })
  }

  return { write, pending, error, setError }
}
