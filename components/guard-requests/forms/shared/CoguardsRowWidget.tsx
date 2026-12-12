'use client'

// Per-row stacked-bar vote widget. Click opens the CoguardsModal for the
// given request. Receives precomputed counts from the parent (batched via
// getCoguardVoteSummaries) so we never run an N+1 fetch when rendering a
// page of rows.
//
// Used in RequestsRecordsTable (Co-guards column on the Movements &
// Requests tab — both table rows and cards).

import { useState } from 'react'
import CoguardsModal, { StackedBar } from './CoguardsModal'
import { TAP_MD } from '@/lib/ui/tap-target'

type Counts = { agree: number; disagree: number; no_response: number; total: number }

export default function CoguardsRowWidget({
  requestId,
  counts,
}: {
  requestId: string
  counts: Counts
}) {
  const [open, setOpen] = useState(false)
  // Captured at click time (not read during render) — the modal's vote
  // list only ever paints post-mount (after getVoteDetails resolves), but
  // this keeps CoguardsModal's relativeTime a pure, prop-driven function.
  const [openNowMs, setOpenNowMs] = useState(0)

  // Edge case: when the request has no co-guard rows at all (rare — usually
  // a detachment with only the subject guard at filing time), fall back to
  // an inert hyphen.
  if (counts.total === 0) {
    return <span className="text-slate-400">—</span>
  }

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          // Don't trigger the row's parent <Link> on the admin queue.
          e.preventDefault()
          e.stopPropagation()
          setOpenNowMs(Date.now())
          setOpen(true)
        }}
        title={`${counts.agree} agree, ${counts.disagree} disagree, ${counts.no_response} pending`}
        className={`block w-28 text-left hover:opacity-80 transition-opacity ${TAP_MD}`}
      >
        <StackedBar counts={counts} compact />
        <div className="mt-0.5 text-[10px] text-slate-500 tabular-nums">
          <span className="text-emerald-700 font-medium">{counts.agree}</span>
          {' / '}
          <span className="text-rose-700 font-medium">{counts.disagree}</span>
          {' / '}
          <span className="text-slate-500">{counts.no_response}</span>
        </div>
      </button>
      <CoguardsModal requestId={requestId} open={open} onClose={() => setOpen(false)} nowMs={openNowMs} />
    </>
  )
}
