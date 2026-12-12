'use client'
// components/guard-requests/records/GuardRequestHighlighter.tsx
//
// Scrolls to and ring-flashes a guard-request row/card when a Guard Requests
// list is deep-linked with ?req=<id> (notification deep-link). Mirrors the
// admin queue StatusSection ?row= scroll mechanism (getElementById + rAF +
// scrollIntoView). Self-mounted by RequestsRecordsTable (its only consumer)
// when highlightReqId is set. Looks for `#req-row-<id>` (table view) or
// `#req-card-<id>` (cards view) and prefers whichever actually has a layout
// box, so the scroll + flash always lands on the visible element.

import { useEffect } from 'react'

export default function GuardRequestHighlighter({ reqId }: { reqId: string }) {
  useEffect(() => {
    const candidates = [
      document.getElementById(`req-row-${reqId}`),
      document.getElementById(`req-card-${reqId}`),
    ].filter((el): el is HTMLElement => el != null)
    const el = candidates.find((c) => c.getClientRects().length > 0) ?? candidates[0]
    if (!el) return
    const raf = requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      el.classList.add('ring-2', 'ring-blue-500', 'ring-offset-2', 'rounded-md', 'transition')
      // Fade the ring after a few seconds so it reads as a one-shot "here it is".
      window.setTimeout(() => {
        el.classList.remove('ring-2', 'ring-blue-500', 'ring-offset-2')
      }, 3500)
    })
    return () => cancelAnimationFrame(raf)
  }, [reqId])

  return null
}
