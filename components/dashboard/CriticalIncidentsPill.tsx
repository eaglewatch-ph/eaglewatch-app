// components/dashboard/CriticalIncidentsPill.tsx
// Wires sa_critical_incidents into the dashboard. Two counters, sourced from
// ci_stats_now (the same RPC the Statistics board and the morning digest read —
// getCriticalIncidentsSummary() in lib/dashboard/actions/critical-incidents.ts):
//   - Active         : tiles.open (is_resolved = false)
//   - Awaiting email : tiles.awaiting_email (resolved, not yet emailed to
//                       the client — review_status = 'pending')
// Click opens a popover with the two lists side-by-side, each row deep-
// linked (?view=<id>) to open the incident quick-look sheet on the queue.
'use client'
import Link from 'next/link'
import { useEffect, useRef, useState, useTransition } from 'react'
import {
  getCriticalIncidentsDetails,
  type CriticalIncidentDetails,
  type CriticalIncidentItem,
  type CriticalIncidentSummary,
} from '@/lib/dashboard/actions/critical-incidents'
import { useDashboardRealtime } from '@/lib/hooks/useDashboardRealtime'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'

const stateClass = {
  green:  'bg-green-50  border-green-200  text-green-800',
  amber:  'bg-amber-50  border-amber-300  text-amber-800  hover:bg-amber-100',
  red:    'bg-red-50    border-red-300    text-red-800    font-semibold hover:bg-red-100',
} as const
const stateDot = {
  green: 'text-green-600 font-bold',
  amber: 'text-amber-600 font-bold',
  red:   'text-red-700   font-bold',
} as const
const riskBadge: Record<string, string> = {
  red:    'bg-red-100    text-red-700',
  orange: 'bg-orange-100 text-orange-700',
  blue:   'bg-blue-100   text-blue-700',
  yellow: 'bg-yellow-100 text-yellow-800',
}

export function CriticalIncidentsPill({ summary }: { summary: CriticalIncidentSummary }) {
  const [open, setOpen] = useState(false)
  const [details, setDetails] = useState<CriticalIncidentDetails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const [liveSummary, setLiveSummary] = useState<CriticalIncidentSummary>(summary)
  const [pulse, setPulse] = useState(false)
  const { latestIncidentEvent } = useDashboardRealtime()

  useEffect(() => {
    if (!latestIncidentEvent) return
    const row = latestIncidentEvent.row
    let pulseTimer: ReturnType<typeof setTimeout> | null = null

    // Realtime can't express IS NULL, so guard soft-deleted rows here.
    // `deleted_at` is present in `p.new` (the full row) forwarded by the provider.
    if (latestIncidentEvent.type === 'insert') {
      // Ignore newly-inserted rows that are already soft-deleted.
      if ((row as Record<string, unknown>).deleted_at != null) {
        return () => {}
      }
      setLiveSummary((prev) => {
        const activeCount = prev.activeCount + 1
        const state: CriticalIncidentSummary['state'] =
          activeCount > 0 || prev.awaitingReviewCount > 0 ? 'red' : 'green'
        return { ...prev, activeCount, state }
      })
      setPulse(true)
      pulseTimer = setTimeout(() => setPulse(false), 2_000)
    } else {
      // If deleted_at became non-null this row moved to Trash — drop it from
      // the live counts rather than applying normal resolved-state logic.
      if ((row as Record<string, unknown>).deleted_at != null) {
        setLiveSummary((prev) => {
          // A soft-deleted row was either active (is_resolved=false) or
          // awaiting review (is_resolved=true, review_status='pending').
          // Decrement whichever bucket it belonged to.
          const wasActive = row.resolved_at === null
          const activeCount = wasActive ? Math.max(0, prev.activeCount - 1) : prev.activeCount
          const awaitingReviewCount = wasActive ? prev.awaitingReviewCount : Math.max(0, prev.awaitingReviewCount - 1)
          const state: CriticalIncidentSummary['state'] =
            activeCount > 0 || awaitingReviewCount > 0 ? 'red' : 'green'
          return { ...prev, activeCount, awaitingReviewCount, state }
        })
        return () => {}
      }
      setLiveSummary((prev) => {
        // resolved_at flipping from null → non-null means an active incident
        // was resolved; decrement activeCount and increment awaitingReviewCount.
        const justResolved = row.resolved_at !== null
        const activeCount = justResolved ? Math.max(0, prev.activeCount - 1) : prev.activeCount
        const awaitingReviewCount = justResolved ? prev.awaitingReviewCount + 1 : prev.awaitingReviewCount
        const state: CriticalIncidentSummary['state'] =
          activeCount > 0 || awaitingReviewCount > 0 ? 'red' : 'green'
        return { ...prev, activeCount, awaitingReviewCount, state }
      })
    }
    return () => { if (pulseTimer) clearTimeout(pulseTimer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestIncidentEvent?.seq])

  // Lazy-load details only when the popover opens.
  useEffect(() => {
    if (!open) return
    setDetails(null)
    setError(null)
    startTransition(async () => {
      try { setDetails(await getCriticalIncidentsDetails()) }
      catch (e) {
        if (isNextRedirect(e)) return // signed out: requireAdmin() redirects, navigation in progress
        addBreadcrumbLazy('load.failed', 'critical-incidents-pill:details')
        setError(actionFailureText(e, loadFailedText('critical incidents')))
      }
    })
  }, [open])

  // Outside-click and Escape close.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current) return
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const isClear = liveSummary.state === 'green'
  const totalCount = liveSummary.activeCount + liveSummary.awaitingReviewCount

  return (
    <div className={pulse ? 'animate-pulse ring-2 ring-red-400 rounded-lg' : ''}>
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => !isClear && setOpen(o => !o)}
        disabled={isClear}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          isClear
            ? 'Critical incidents — none open'
            : `Critical incidents — ${liveSummary.activeCount} active, ${liveSummary.awaitingReviewCount} awaiting the client email. Click to see the list.`
        }
        className={`w-full flex items-center justify-between px-3.5 py-2 rounded-lg text-xs border transition-colors ${TAP_MD} ${
          stateClass[liveSummary.state]
        } ${isClear ? 'cursor-default' : 'cursor-pointer'} ${open ? 'ring-2 ring-offset-1 ring-amber-300' : ''}`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <span aria-hidden="true" className={stateDot[liveSummary.state]}>
            {isClear ? '✓' : '!'}
          </span>
          {isClear ? (
            <span className="font-semibold">Critical Incidents — None open</span>
          ) : (
            <>
              <span className="font-semibold">
                Critical Incidents — {totalCount}
              </span>
              <span className="text-[11px] opacity-80">
                {liveSummary.activeCount} active · {liveSummary.awaitingReviewCount} resolved, awaiting email
              </span>
            </>
          )}
        </div>
        <span aria-hidden="true" className="text-[11px] opacity-70 shrink-0 ml-2">
          {isClear
            ? 'SA-filed escalations awaiting review or the client email · all clear'
            : open ? '▾' : '▸'}
        </span>
      </button>

      {open && !isClear && (
        <div
          role="dialog"
          aria-label="Critical incidents details"
          className="absolute left-0 right-0 top-full mt-2 z-30 bg-white border border-gray-200 rounded-lg shadow-lg max-h-[60dvh] overflow-y-auto"
        >
          {error ? (
            <div className="p-4 text-xs text-red-700 bg-red-50">
              <strong className="block mb-1">Failed to load</strong>
              <span className="font-mono text-[11px]">{error}</span>
            </div>
          ) : !details || pending ? (
            <div className="p-4 text-xs text-gray-500">Loading…</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-gray-100">
              <IncidentColumn
                heading="Active"
                hint={`Open in the field · ${details.activeTotal} total`}
                items={details.active}
                empty="No active critical incidents."
                accent="amber"
              />
              <IncidentColumn
                heading="Resolved, awaiting email"
                hint={`Closed by SA — not yet emailed to the client · ${details.awaitingReviewTotal} total`}
                items={details.awaitingReview}
                empty="No incidents awaiting the client email."
                accent="red"
              />
            </div>
          )}
          <div className="px-4 py-2.5 border-t border-gray-100 bg-gray-50">
            <Link
              href={liveSummary.href}
              className={cn('inline-flex items-center md:inline text-xs font-medium text-blue-600 hover:text-blue-700', TAP_MD)}
            >
              Open full incident queue →
            </Link>
          </div>
        </div>
      )}
    </div>
    </div>
  )
}

function IncidentColumn({
  heading, hint, items, empty, accent,
}: {
  heading: string
  hint: string
  items: CriticalIncidentItem[]
  empty: string
  accent: 'amber' | 'red'
}) {
  const headColor = accent === 'red' ? 'text-red-700' : 'text-amber-700'
  return (
    <div>
      <div className="px-4 py-2 border-b border-gray-100">
        <h4 className={`text-xs font-semibold ${headColor}`}>{heading}</h4>
        <p className="text-[10px] text-gray-500 mt-0.5">{hint}</p>
      </div>
      {items.length === 0 ? (
        <p className="px-4 py-6 text-xs text-gray-400 text-center">{empty}</p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {items.map(it => {
            const date = it.incidentDateIso
              ? new Date(it.incidentDateIso).toLocaleDateString('en-PH', {
                  month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
                })
              : '—'
            const daysClass =
              it.daysPending >= 7 ? 'bg-red-100 text-red-700'
              : it.daysPending >= 3 ? 'bg-amber-100 text-amber-800'
              : 'bg-gray-100 text-gray-700'
            const daysLabel = it.daysPending === 0
              ? 'today'
              : `${it.daysPending}d`
            return (
              <li key={it.id}>
                <Link
                  href={it.href}
                  className={cn('block px-4 py-2 hover:bg-gray-50 transition-colors', TAP_MD)}
                >
                  <div className="flex items-center gap-2 mb-0.5">
                    {it.risk && (
                      <span className={`text-[10px] uppercase font-semibold px-1.5 py-px rounded ${riskBadge[it.risk.toLowerCase()] ?? 'bg-gray-100 text-gray-700'}`}>
                        {it.risk}
                      </span>
                    )}
                    <span className="text-xs font-medium text-gray-900 truncate flex-1 min-w-0">
                      {it.type ?? 'Incident'}
                    </span>
                    <span
                      className={`text-[10px] font-semibold tabular-nums shrink-0 px-1.5 py-px rounded ${daysClass}`}
                      title={accent === 'red'
                        ? `${it.daysPending} day${it.daysPending === 1 ? '' : 's'} since SA resolved — awaiting the client email`
                        : `${it.daysPending} day${it.daysPending === 1 ? '' : 's'} since SA filed`}
                    >
                      {daysLabel}
                    </span>
                  </div>
                  <p className="text-[10px] text-gray-500 truncate">
                    {[it.ref, it.detachmentName, date].filter(Boolean).join(' · ')}
                  </p>
                  {it.saName && (
                    <p className="text-[10px] text-gray-400 truncate mt-0.5">
                      SA: <span className="text-gray-600">{it.saName}</span>
                    </p>
                  )}
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
