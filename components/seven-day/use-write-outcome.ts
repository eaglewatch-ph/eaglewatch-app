'use client'

// What a 7th-day write does with a RETURNED error, in one place (h34 / h21). The writes revalidate the page themselves, so a successful one needs
// NO refresh; only the failures do:
//   - a returned error revalidated nothing: a stale-case answer (P0409) toasts and refreshes ONCE, so the list shows what changed; any other
//     returned error is shown inline by the caller, and a refresh an earlier rejected attempt left owed runs here;
//   - a REJECTED call (network drop, deploy) is handled in the caller's own catch (actionFailureText + breadcrumb + one refresh unless signed out),
//     where the signed-out lint can see it. `safeRefresh` is returned for that.
import { useCallback } from 'react'
import { toast } from 'sonner'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { sevenDayErrorText } from '@/lib/seven-day/errors'

const STALE_TEXT = sevenDayErrorText('P0409')

export function useWriteOutcome() {
  const safeRefresh = useSafeRefresh()

  /** After the action RETURNED `{ error }`. Returns true when the case is stale (the caller closes its dialog: the toast says why). */
  const onReturnedError = useCallback((error: string): boolean => {
    const owed = noteServerReached()
    if (error === STALE_TEXT) {
      toast.error(STALE_TEXT)
      void safeRefresh()
      return true
    }
    if (owed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    return false
  }, [safeRefresh])

  return { onReturnedError, safeRefresh }
}
