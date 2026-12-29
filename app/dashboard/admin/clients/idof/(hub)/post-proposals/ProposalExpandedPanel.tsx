'use client'

// app/dashboard/admin/clients/idof/(hub)/post-proposals/ProposalExpandedPanel.tsx
//
// Inline-expansion panel for one row on the cross-site Post Proposals queue
// (PR1 Task 9). Row-level context (live posts, IDOF ledger, areas) is NOT
// preloaded for every row in the list — it is fetched lazily via the
// getReviewContext server action only when this row's panel mounts, i.e.
// only when the admin actually expands it.
//
// A 'submitted' row mounts the SAME ReviewPanel the single-detachment posts
// page uses (components/post-proposals/ReviewPanel.tsx) — same
// Approve/Reject/link-IDOF affordances, same evaluateGate/validateProposal
// checks. Every other status (draft / approved / rejected) gets a lighter
// read-only summary: ReviewPanel always renders live Approve/Reject buttons
// regardless of the proposal's own status (it assumes its caller only ever
// mounts it for a 'submitted' proposal — see PendingChangesPanel.tsx, which
// enforces that same rule), so mounting it on an already-decided proposal
// would offer actions the RPC has to refuse.

import { useEffect, useState } from 'react'
import { ReviewPanel } from '@/components/post-proposals/ReviewPanel'
import { KindChip } from '@/components/post-proposals/ProposalRow'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { getReviewContext, type ReviewContext } from './actions'
import type { ProposalQueueRow } from './proposal-queue-config'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { actionFailureText } from '@/lib/ui/failure-text'

type PanelState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; ctx: ReviewContext }

function ReadOnlyProposalSummary({ ctx }: { ctx: ReviewContext }) {
  const { proposal } = ctx
  return (
    <div className="space-y-3">
      <ul className="space-y-1.5">
        {proposal.items.map((item) => (
          <li
            key={item.clientKey}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm"
          >
            <KindChip kind={item.op} />
            <span className="font-medium text-zinc-900">{item.post_code || '(no code)'}</span>
            <span className="text-zinc-500">{item.post_name}</span>
          </li>
        ))}
        {proposal.items.length === 0 && <li className="text-xs text-zinc-500">No items on this proposal.</li>}
      </ul>
      {proposal.status === 'rejected' && (
        <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          Rejected{proposal.reviewed_at ? ` ${formatTimestampDatePHT(proposal.reviewed_at, { month: 'short' })}` : ''}
          {proposal.reject_reason ? `: ${proposal.reject_reason}` : '.'}
        </p>
      )}
      {proposal.status === 'approved' && (
        <p className="text-xs text-zinc-500">
          Applied{proposal.applied_at ? ` ${formatTimestampDatePHT(proposal.applied_at, { month: 'short' })}` : ''}.
        </p>
      )}
      {proposal.status === 'draft' && <p className="text-xs text-zinc-500">Still a draft — not yet submitted for approval.</p>}
    </div>
  )
}

export default function ProposalExpandedPanel({ row }: { row: ProposalQueueRow }) {
  const [state, setState] = useState<PanelState>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    setState({ status: 'loading' })
    // Opens on page load via ?row=: not before the page has finished streaming
    // in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : getReviewContext(row.id)))
      .then((res) => {
        if (cancelled || !res) return
        if (!res.ok) {
          setState({ status: 'error', error: res.error })
          return
        }
        setState({ status: 'ready', ctx: res.data })
      })
      .catch((e) => {
        if (!cancelled) setState({ status: 'error', error: actionFailureText(e, 'Could not load this proposal. Please try again.') })
      })
    return () => {
      cancelled = true
    }
  }, [row.id])

  return (
    <div className="border-t border-gray-200 bg-gray-50 p-4">
      {state.status === 'loading' && <p className="text-sm text-zinc-500">Loading proposal…</p>}
      {state.status === 'error' && <p className="text-sm text-rose-700">{state.error}</p>}
      {state.status === 'ready' && row.status === 'submitted' && (
        <ReviewPanel
          proposal={state.ctx.proposal}
          live={state.ctx.live}
          idofs={state.ctx.idofs}
          areas={state.ctx.areas}
          todayStr={state.ctx.todayStr}
          idofOptions={state.ctx.idofOptions}
          detachmentId={row.detachmentId ?? ''}
          canEdit={state.ctx.canEdit}
          darOn={state.ctx.darOn}
        />
      )}
      {state.status === 'ready' && row.status !== 'submitted' && <ReadOnlyProposalSummary ctx={state.ctx} />}
    </div>
  )
}
