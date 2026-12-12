'use client'
// Undecided AI suggestions on one Critical Incident, for the queue side sheet's
// send-email nudge (3a, owner decision 5). Uses the read-only counts route —
// never the review route, which can make a paid model call — and a route
// handler, not a Server Action, so a send from the sheet is never queued behind
// it (3a Codex C1). A nudge is a
// convenience: any failure (a refusal, a rejected call, a slow reply, a report
// switch mid-fetch) reads as 0 (no nudge), never a blocked send.
import { useEffect, useState } from 'react'
import { fetchGrammarPendingCounts } from './grammar-fetch'

export function useCiPendingCount(reportId: string | null, enabled: boolean): number {
  const [state, setState] = useState<{ id: string; n: number } | null>(null)
  useEffect(() => {
    // Forget any earlier count first: a disable/re-enable or an id round trip
    // (a -> b -> a) must never show the old number while the re-fetch is pending.
    setState(null)
    if (!enabled || !reportId) return
    let live = true
    fetchGrammarPendingCounts('ci', [reportId])
      .then((r) => {
        if (live && 'ok' in r && r.ok) setState({ id: reportId, n: r.data[reportId] ?? 0 })
      })
      .catch(() => { /* no nudge */ })
    return () => { live = false }
  }, [reportId, enabled])
  return enabled && reportId && state?.id === reportId ? state.n : 0
}
