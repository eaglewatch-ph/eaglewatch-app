// components/post-proposals/ProposalStatusPill.tsx — small status badge for a
// post proposal. Plain presentational component; no writes, no server calls.
'use client'

import type { ProposalStatus } from '@/lib/post-proposals/types'

const TONE: Record<ProposalStatus, string> = {
  draft: 'bg-zinc-100 text-zinc-700 border-zinc-200',
  submitted: 'bg-amber-50 text-amber-800 border-amber-200',
  approved: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  rejected: 'bg-rose-50 text-rose-800 border-rose-200',
}

const LABEL: Record<ProposalStatus, string> = {
  draft: 'Draft',
  submitted: 'Awaiting approval',
  approved: 'Approved',
  rejected: 'Rejected',
}

/** No open proposal yet — the editor is building a fresh draft that hasn't been saved. */
export function ProposalStatusPill({ status }: { status: ProposalStatus | null }) {
  if (status === null) {
    return (
      <span className="inline-flex items-center rounded-full border border-dashed border-zinc-300 bg-white px-2.5 py-0.5 text-xs font-medium text-zinc-500">
        New draft
      </span>
    )
  }
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${TONE[status]}`}>
      {LABEL[status]}
    </span>
  )
}
