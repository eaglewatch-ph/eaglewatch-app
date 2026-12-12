'use client'

// components/guard-requests/forms/shared/CoguardsModal.tsx
//
// Co-guard agreement details — shared between:
//   - supervisor roster table (modal mode)
//   - admin queue table (modal mode)
//   - admin detail page "Recommendations & votes" (embedded mode, no chrome)
//   - notifications "View all votes" (modal mode)
//
// Loads the role-conditional payload via the getVoteDetails server action on
// first open (and after a vote is cast). The action gates by viewer role
// (Track C) so the two faces below are driven by data, not just CSS:
//   ADMIN (details.viewerIsAdmin):
//     - the filing supervisor's recommendation block (name + stance + reason
//       /remarks; an explicit "none recorded" line when absent)
//     - stacked bar widget (agree/disagree/no_response counts)
//     - filter chips + named co-guard vote table (name · vote · timestamp)
//   PEER (guard/supervisor):
//     - stacked bar widget only (aggregate counts; NO names, NO supervisor —
//       these never leave the server in a peer payload)
//     - an "individual votes are anonymous" note
//   BOTH: inline vote-cast pills for the current user (only if they are a
//     co-guard for this request).
//
// Notes:
//   - When `embedded` is true the outer overlay/backdrop is suppressed.
//     The component still renders the widget, chips, and table; the host
//     page supplies its own section card. `open` is also ignored in
//     embedded mode — the host controls visibility by mounting/unmounting.
//   - Vote casting calls `voteOnRequest`; on success we refetch
//     getVoteDetails so the bar / counts / "Voted X ago" UI reflects the
//     new state without a full page reload.

import { useCallback, useEffect, useRef, useState, useTransition } from 'react'
import { voteOnRequest } from '@/lib/guard-requests/actions'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { getVoteDetails } from '@/lib/guard-requests/vote-queries'
import type { CoguardVoteDetailsResult } from '@/lib/guard-requests/vote-shaping'
import type { CoguardVote, RequestType } from '@/lib/guard-requests/types'
import { TAP_MD, TAP_SM } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { cn } from '@/lib/utils'

type Props = {
  requestId: string
  open: boolean
  /** Modal-mode close handler. OMIT in `embedded` mode — passing a function
   * from a Server Component (the admin detail page) to this Client Component
   * is an RSC violation that crashes at render ("Event handlers cannot be
   * passed to Client Component props"). Embedded mode never calls it. */
  onClose?: () => void
  /** Render without modal chrome (no backdrop / fixed overlay). The host
   * is responsible for visibility and layout. Defaults to false. */
  embedded?: boolean
  /** The request's type. When provided, the no-co-guards empty state can say
   * co-guard voting doesn't apply to vacation-leave / transfer requests,
   * instead of the genuine "none seeded" diagnostic for swap / consec. */
  requestType?: RequestType
  // Server-computed in embedded mode (the detail page); the gated modal
  // caller (NotificationCard) computes it at open time. Never derive from
  // Date.now() here — the votes list only ever renders post-mount (after
  // getVoteDetails resolves), but a prop keeps relativeTime pure/testable.
  nowMs: number
}

const VOTE_BADGE: Record<CoguardVote, { label: string; cls: string }> = {
  agree:       { label: 'Agreed',     cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  disagree:    { label: 'Disagreed',  cls: 'bg-rose-100 text-rose-800 border-rose-200' },
  no_response: { label: 'No response', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
}

const SUP_REC_LABELS: Record<'yes' | 'no' | 'for_revision', string> = {
  yes: 'Recommends — Yes', no: 'Recommends — No', for_revision: 'Wants revision',
}
const SUP_REC_COLORS: Record<'yes' | 'no' | 'for_revision', string> = {
  yes: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  no: 'border-rose-200 bg-rose-50 text-rose-700',
  for_revision: 'border-amber-200 bg-amber-50 text-amber-700',
}

type Filter = 'all' | CoguardVote

/** The votes could not be loaded. Worded for a guard (no "reload"): the Try again button re-runs this modal's own load. */
const LOAD_FAILED_TEXT = "Couldn't load the votes — check your connection, then tap Try again."

export default function CoguardsModal(p: Props) {
  const [details, setDetails] = useState<CoguardVoteDetailsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [castError, setCastError] = useState<string | null>(null)
  const [castPending, startCast] = useTransition()
  // When the user clicks "Change" we re-enable the pills even though the
  // existing voted_at would normally hide them.
  const [forceCastMode, setForceCastMode] = useState(false)
  // Focus trap for the modal-mode backdrop dialog (role="dialog" lives on the
  // outer overlay div below). Inert in embedded mode (no overlay rendered).
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(!p.embedded && p.open, dialogRef)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const d = await getVoteDetails(p.requestId)
      setDetails(d)
    } catch (e) {
      addBreadcrumbLazy('load.failed', 'coguards:votes')
      setError(actionFailureText(e, LOAD_FAILED_TEXT))
    } finally {
      setLoading(false)
    }
  }, [p.requestId])

  useEffect(() => {
    if (!p.embedded && !p.open) return
    void load()
  }, [p.embedded, p.open, load])

  if (!p.embedded && !p.open) return null

  const body = (
    <Body
      details={details}
      loading={loading}
      error={error}
      filter={filter}
      onFilter={setFilter}
      castPending={castPending}
      castError={castError}
      forceCastMode={forceCastMode}
      requestType={p.requestType}
      nowMs={p.nowMs}
      onChange={() => setForceCastMode(true)}
      onRetry={() => { void load() }}
      onCast={(vote) => {
        setCastError(null)
        startCast(async () => {
          try {
            const res = await voteOnRequest({ request_id: p.requestId, vote })
            if (!res.ok) {
              setCastError(res.error)
              // The vote may have been saved (a lost reply): show the truth, not the pills' old state.
              if (res.outcomeUnknown) void load()
              return
            }
            setForceCastMode(false)
            await load()
          } catch (e) {
            if (isNextRedirect(e)) return // navigation in progress — no message
            // The call rejected, so the vote may have landed: a fixed sentence and one re-read of the votes (the modal's own refresh).
            addBreadcrumbLazy('action.rejected', 'coguards:vote')
            setCastError(actionFailureText(e, maybeDoneText('Saving your vote', 'saved')))
            void load()
          }
        })
      }}
    />
  )

  if (p.embedded) {
    return <div className="space-y-3">{body}</div>
  }

  return (
    <div
      ref={dialogRef}
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-2 sm:p-4 overflow-y-auto"
      onClick={p.onClose}
      role="dialog"
      aria-modal="true"
    >
      {/* Fill the mobile viewport (margin-only via p-2 above) so the
          stacked-bar / chip filters / vote table all breathe. Bump up
          to centered max-w-xl card on >=sm. */}
      <div
        className="w-full max-w-xl my-auto bg-white border border-slate-200 rounded-lg shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200">
          <h2 className="text-sm font-bold uppercase tracking-wide text-slate-700">
            Co-guard Agreement
          </h2>
          <button
            type="button"
            onClick={p.onClose}
            className={cn('text-xs font-medium text-slate-500 hover:text-slate-800 px-3 py-2 rounded-md hover:bg-slate-100', TAP_SM)}
          >
            Close
          </button>
        </div>
        <div className="px-4 py-3 space-y-3">{body}</div>
      </div>
    </div>
  )
}

// ────────────────────────────────────────────────────────────────────────────
// Body — used identically in modal + embedded mode.

function Body({
  details,
  loading,
  error,
  filter,
  onFilter,
  castPending,
  castError,
  forceCastMode,
  requestType,
  nowMs,
  onChange,
  onRetry,
  onCast,
}: {
  details: CoguardVoteDetailsResult | null
  loading: boolean
  error: string | null
  requestType?: RequestType
  nowMs: number
  filter: Filter
  onFilter: (f: Filter) => void
  castPending: boolean
  castError: string | null
  forceCastMode: boolean
  onChange: () => void
  onRetry: () => void
  onCast: (vote: CoguardVote) => void
}) {
  if (loading && !details) {
    return <p className="text-xs text-slate-500 italic">Loading votes…</p>
  }
  if (error) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-rose-600">{error}</p>
        <button
          type="button"
          onClick={onRetry}
          disabled={loading}
          className={cn('rounded-md border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50', TAP_SM)}
        >
          Try again
        </button>
      </div>
    )
  }
  if (!details) return null

  const myVote = details.myVote
  const showCastPills = !!details.myCoguardId && (forceCastMode || !myVote?.voted_at)

  // Hoist the admin supervisor block above the "no co-guards" early return so
  // admins can still see a recommendation even on single-post requests (which
  // have no eligible co-guards and would otherwise short-circuit).
  const supervisorBlock = !details.viewerIsAdmin ? null : details.supervisor ? (
    <div className="mb-3 rounded-md border border-indigo-100 bg-indigo-50/40 p-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold text-slate-900">
          {details.supervisor.name ?? 'Supervisor'}{' '}
          <span className="font-normal text-slate-500">· recommendation</span>
        </span>
        <span className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-semibold ${SUP_REC_COLORS[details.supervisor.stance]}`}>
          {SUP_REC_LABELS[details.supervisor.stance]}
        </span>
      </div>
      {details.supervisor.reason && (
        <p className="mt-1 text-xs text-slate-600">
          <span className="font-medium">Reason:</span> {details.supervisor.reason}
        </p>
      )}
      {details.supervisor.remarks && (
        <p className="mt-0.5 text-xs text-slate-600 italic">{details.supervisor.remarks}</p>
      )}
    </div>
  ) : (
    <p className="mb-3 text-xs text-slate-500 italic">No supervisor recommendation recorded.</p>
  )

  if (details.counts.total === 0) {
    // Co-guard voting only applies to swap / consecutive day-off. For VL and
    // transfer there were never co-guards to seed, so the "none seeded"
    // diagnostic would be misleading (the unified admin panel renders for all
    // types). Say so explicitly when we know the type.
    const votingApplies = requestType !== 'vacation_leave' && requestType !== 'transfer'
    return (
      <>
        {supervisorBlock}
        <p className="text-xs text-slate-500 italic">
          {votingApplies
            ? 'No co-guards were seeded for this request. (This usually means the detachment had no other eligible guards at filing time.)'
            : 'Co-guard voting doesn’t apply to this request type.'}
        </p>
      </>
    )
  }

  const filtered = filter === 'all'
    ? details.votes
    : details.votes.filter((v) => v.vote === filter)

  return (
    <>
      {supervisorBlock}
      <StackedBar counts={details.counts} />

      {details.myCoguardId && (
        <div className="rounded-md bg-blue-50 border border-blue-200 px-3 py-2 space-y-2">
          <p className="text-xs font-semibold text-blue-900">
            You are listed as a co-guard for this request.
          </p>
          {showCastPills ? (
            <>
              <div className="flex items-center gap-2">
                <CastPill onClick={() => onCast('agree')} disabled={castPending} variant="agree">
                  Agree
                </CastPill>
                <CastPill onClick={() => onCast('disagree')} disabled={castPending} variant="disagree">
                  Disagree
                </CastPill>
                {castPending && (
                  <span className="text-xs text-slate-500 italic">Saving…</span>
                )}
              </div>
              {castError && <p className="text-xs text-rose-600">{castError}</p>}
            </>
          ) : (
            <p className="text-xs text-blue-900">
              {myVote?.vote === 'agree' ? 'You agreed' : 'You disagreed'}
              {myVote?.voted_at && <> · {relativeTime(myVote.voted_at, nowMs)}</>}
              {' · '}
              <button
                type="button"
                onClick={onChange}
                className={`font-semibold underline hover:text-blue-700 ${TAP_MD}`}
              >
                Change
              </button>
            </p>
          )}
        </div>
      )}

      {details.viewerIsAdmin ? (
        <>
          <FilterChips counts={details.counts} active={filter} onChange={onFilter} />
          <div className="overflow-x-auto rounded-md border border-slate-200">
            <table className="min-w-full text-xs">
              <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide">
                <tr>
                  <th className="px-3 py-2 text-left">Co-guard</th>
                  <th className="px-3 py-2 text-left">Vote</th>
                  <th className="px-3 py-2 text-left">When</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {filtered.map((v) => (
                  <tr key={v.id}>
                    <td className="px-3 py-2 whitespace-nowrap text-slate-900">{v.coguard_name}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-semibold ${VOTE_BADGE[v.vote].cls}`}
                      >
                        {VOTE_BADGE[v.vote].label}
                      </span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-slate-600">
                      {v.voted_at ? `Voted ${relativeTime(v.voted_at, nowMs)}` : 'Awaiting'}
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={3} className="px-3 py-3 text-center text-xs text-slate-500 italic">
                      No co-guards match this filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="mt-3 text-xs text-slate-500">
          Counts only — individual votes are anonymous.
          {details.myCoguardId && (
            <> {showCastPills ? 'Cast your vote above.' : 'Your vote is recorded above.'}</>
          )}
        </p>
      )}
    </>
  )
}

// ────────────────────────────────────────────────────────────────────────────
// Stacked bar widget — used inside the modal/embedded header AND exported
// for the per-row mini variant in tables.

export function StackedBar({
  counts,
  compact = false,
}: {
  counts: { agree: number; disagree: number; no_response: number; total: number }
  compact?: boolean
}) {
  const total = Math.max(counts.total, 1)  // avoid /0
  const a = (counts.agree / total) * 100
  const d = (counts.disagree / total) * 100
  const n = (counts.no_response / total) * 100
  const height = compact ? 'h-1.5' : 'h-2.5'

  return (
    <div className="space-y-1">
      <div className={`flex w-full overflow-hidden rounded-full bg-slate-100 ${height}`}>
        {counts.agree    > 0 && <span className="bg-emerald-500" style={{ width: `${a}%` }} />}
        {counts.disagree > 0 && <span className="bg-rose-500"    style={{ width: `${d}%` }} />}
        {counts.no_response > 0 && <span className="bg-slate-400" style={{ width: `${n}%` }} />}
      </div>
      {!compact && (
        <div className="flex items-center gap-3 text-[11px] text-slate-600">
          <Legend dotCls="bg-emerald-500" label={`${counts.agree} agree`} />
          <Legend dotCls="bg-rose-500"    label={`${counts.disagree} disagree`} />
          <Legend dotCls="bg-slate-400"   label={`${counts.no_response} no response`} />
        </div>
      )}
    </div>
  )
}

function Legend({ dotCls, label }: { dotCls: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`inline-block w-2 h-2 rounded-full ${dotCls}`} />
      {label}
    </span>
  )
}

function FilterChips({
  counts,
  active,
  onChange,
}: {
  counts: { agree: number; disagree: number; no_response: number; total: number }
  active: Filter
  onChange: (f: Filter) => void
}) {
  const items: { key: Filter; label: string; n: number }[] = [
    { key: 'all',         label: 'All',         n: counts.total },
    { key: 'agree',       label: 'Agreed',      n: counts.agree },
    { key: 'disagree',    label: 'Disagreed',   n: counts.disagree },
    { key: 'no_response', label: 'No response', n: counts.no_response },
  ]
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map(({ key, label, n }) => {
        const isActive = active === key
        return (
          <button
            key={key}
            type="button"
            onClick={() => onChange(key)}
            className={`text-[11px] font-medium px-2 py-0.5 rounded-full border transition-colors ${TAP_MD} ${
              isActive
                ? 'bg-slate-900 border-slate-900 text-white'
                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}
          >
            {label} <span className="tabular-nums opacity-70">({n})</span>
          </button>
        )
      })}
    </div>
  )
}

function CastPill({
  onClick,
  disabled,
  variant,
  children,
}: {
  onClick: () => void
  disabled: boolean
  variant: 'agree' | 'disagree'
  children: React.ReactNode
}) {
  const cls = variant === 'agree'
    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
    : 'bg-white border border-slate-300 text-slate-700 hover:bg-slate-50'
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`px-4 py-2.5 sm:px-3 sm:py-1 rounded-md text-xs font-medium disabled:opacity-50 ${TAP_SM} ${cls}`}
    >
      {children}
    </button>
  )
}

// Minimal relative-time formatter — avoids pulling in dayjs / date-fns
// just for this one widget. PHT formatting isn't important here because
// these timestamps are always recent (votes happen within days of filing).
function relativeTime(iso: string, nowMs: number): string {
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return ''
  const secs = Math.round((nowMs - t) / 1000)
  if (secs < 60) return 'just now'
  const mins = Math.round(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.round(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.round(hrs / 24)
  if (days < 7) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}
