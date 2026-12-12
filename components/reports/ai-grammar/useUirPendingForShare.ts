'use client'
// The share dialog's "N AI grammar suggestions haven't been reviewed" line (3d-1 Task 8, U9). Read-only counts ROUTE via
// tallyUirPending — never the review route, so this can never make a paid model call. The line is information only: any
// failure, refusal, timeout or zero reads as null (no line), and the hook never throws. The lookup is bounded to 4 s and aborted
// when the dialog closes or unmounts, so a late reply can't paint a count on a dialog that was closed or re-pointed.
import { useEffect, useState } from 'react'
import { tallyUirPending } from './uir-pending-tally'

export const SHARE_LOOKUP_TIMEOUT_MS = 4000

export function useUirPendingForShare(uirId: string, enabled: boolean): number | null {
  const [state, setState] = useState<{ id: string; n: number } | null>(null)
  useEffect(() => {
    // Forget any earlier count first: close → re-open, or another UIR, never shows the old number while the lookup runs.
    setState(null)
    if (!enabled) return
    const ctl = new AbortController()
    void tallyUirPending([uirId], { timeoutMs: SHARE_LOOKUP_TIMEOUT_MS, signal: ctl.signal }).then((t) => {
      if (!ctl.signal.aborted && t.covered === 1 && t.suggestions > 0) setState({ id: uirId, n: t.suggestions })
    })   // tallyUirPending never rejects
    return () => ctl.abort()
  }, [uirId, enabled])
  return enabled && state?.id === uirId ? state.n : null
}
