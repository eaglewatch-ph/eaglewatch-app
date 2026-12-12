// app/dashboard/supervisors-portal/roster/forms/shared/DetachmentDetailsPanel.tsx
'use client'

import { useEffect, useState } from 'react'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_SM } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  fetchDetachmentSnapshot,
  fetchCoincidingRequests,
} from '@/lib/guard-requests/decision-support-actions'
import {
  projectMddbdo,
  projectedLackingRegulars,
  projectedLackingRelievers,
  type DetachmentSnapshot,
} from '@/lib/guard-requests/decision-support-pure'

type CoincidingList = Awaited<ReturnType<typeof fetchCoincidingRequests>>

type PanelData = {
  snap: DetachmentSnapshot
  coinciding: CoincidingList
}

export default function DetachmentDetailsPanel({
  detachmentId, startDate, endDate, subjectGuardId, hideProjection = false,
}: {
  detachmentId: string
  startDate: string
  endDate: string                  // = startDate for 1-day requests
  subjectGuardId: string
  hideProjection?: boolean         // Transfer omits projections
}) {
  const [data, setData] = useState<PanelData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // "Try again" re-runs the load effect (same pattern as CoguardsModal / SubmissionDrawer).
  const [retryTick, setRetryTick] = useState(0)

  useEffect(() => {
    // Defensive: form already gates on start/end being non-empty, but skip
    // the round-trip if any required prop is missing.
    if (!detachmentId || !startDate || !endDate || !subjectGuardId) {
      setLoading(false)
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)

    // No debounce — matches ProfileFacts.tsx convention in
    // app/dashboard/admin/deployment/guard-movement/forms/shared/. Date
    // inputs change in chunky steps anyway (you pick a date, not type
    // digits), so debouncing wouldn't save much.
    // // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : Promise.all([
        fetchDetachmentSnapshot(detachmentId, startDate),
        fetchCoincidingRequests(detachmentId, startDate, endDate, subjectGuardId),
      ])))
      .then((res) => {
        if (cancelled || !res) return
        const [snap, coinciding] = res
        setData({ snap, coinciding })
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        addBreadcrumbLazy('load.failed', 'detachment-details-panel:load')
        // Guard-facing: no "reload" wording.
        setError(actionFailureText(err, failedText('Loading the detachment context')))
        setLoading(false)
      })

    return () => { cancelled = true }
  }, [detachmentId, startDate, endDate, subjectGuardId, retryTick])

  if (loading) {
    return <div className="text-xs text-slate-400 italic">Loading detachment context…</div>
  }
  if (error) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-rose-600">{error}</p>
        <button
          type="button"
          onClick={() => setRetryTick((t) => t + 1)}
          className={cn('rounded-md border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50', TAP_SM)}
        >
          Try again
        </button>
      </div>
    )
  }
  if (!data) {
    return <div className="text-xs text-slate-400 italic">No detachment context available.</div>
  }

  const { snap, coinciding } = data

  // A sub whose main this viewer cannot see: never the pool's numbers (spec §8).
  if (snap.kind === 'pooled') {
    return (
      <div className="space-y-3 text-sm">
        <div className="text-xs text-slate-600 px-3 py-2 bg-slate-50 border border-slate-200 rounded-md">
          Pooled with {snap.mainName} — the staffing projection is on the main detachment.
        </div>
        {coincidingBlock(coinciding)}
      </div>
    )
  }
  // No snapshot evidence for the date: say so, never render zeros.
  if (snap.kind === 'unavailable') {
    return (
      <div className="space-y-3 text-sm">
        <div className="text-xs text-slate-500 italic">
          No staffing snapshot for this date yet — projections are unavailable.
        </div>
        {coincidingBlock(coinciding)}
      </div>
    )
  }

  // K = 0: the main has no reliever ratio, so there is no reliever figure to show (K and MDDBDO already read '—')
  const noRatio = snap.workRestRatio <= 0
  const projMddbdo = projectMddbdo({
    R: snap.requiredRegularWeek, A: snap.cushion, W: snap.dowReductions, K: snap.workRestRatio, guardsLeaving: 1,
  })
  const projLackReg = projectedLackingRegulars({ onDutyCount: snap.onDutyCount, neededToday: snap.neededToday, guardsLeaving: 1 })
  const projLackRlvr = projectedLackingRelievers({
    relieversNeeded: snap.relieversNeeded, onDutyCount: snap.onDutyCount, neededToday: snap.neededToday, guardsLeaving: 1,
  })

  return (
    <div className="space-y-3 text-sm">
      {snap.poolLabel && (
        <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500">{snap.poolLabel}</div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Tile label="On Day-off" value={String(snap.cushion)} tone={snap.cushion > 0 ? 'good' : 'neutral'} />
        <Tile label="Relievers"  value={noRatio ? '—' : snap.relieversExcess >= 0 ? `+${snap.relieversExcess} excess` : `${snap.relieversExcess} lacking`}
              tone={noRatio ? 'neutral' : snap.relieversExcess >= 0 ? 'good' : 'warn'} />
      </div>
      <Tile label="Current MDDBDO" value={snap.currentMddbdo === null ? '—' : `${snap.currentMddbdo.toFixed(1)} days`}
            sub={`R=${snap.requiredRegularWeek} · A=${snap.cushion} · K=${snap.workRestRatio > 0 ? snap.workRestRatio : '—'}`} />

      {coincidingBlock(coinciding)}

      {!hideProjection && (
        <div className="rounded-md border border-amber-200 bg-amber-50/60 p-3">
          <div className="text-[10px] uppercase tracking-wide font-bold text-amber-700 mb-2">⚠ If this request is approved</div>
          <div className="space-y-1 text-xs">
            <Row label="Expected lacking regulars" value={String(projLackReg)} />
            <Row label="Expected lacking relievers" value={noRatio ? '—' : String(projLackRlvr)} />
            <Row label="Projected MDDBDO" value={projMddbdo === null ? '—' : `${projMddbdo.toFixed(1)} days`} />
          </div>
        </div>
      )}
    </div>
  )
}

function coincidingBlock(coinciding: CoincidingList) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500 mb-1">Already filed for these dates</div>
      {coinciding.length === 0 ? (
        <div className="text-xs text-slate-400 italic">No coinciding requests.</div>
      ) : (
        <ul className="space-y-1">
          {coinciding.map((c: CoincidingRow) => (
            <li key={c.id} className="text-xs px-2 py-1 bg-amber-50 border-l-2 border-amber-300 rounded">
              <strong className="text-slate-800">{embeddedFullName(c.employees) ?? '—'}</strong>
              {' · '}{c.request_type.replace('_', ' ')} {c.start_date}
              {c.end_date && c.end_date !== c.start_date ? `–${c.end_date}` : ''}
              {' · '}<span className="text-amber-700 font-medium">{c.status}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// Embedded FK from PostgREST may be a single object or an array depending on
// the relationship cardinality detection — normalize both shapes.
type EmbeddedEmployee = { full_name: string | null } | { full_name: string | null }[] | null | undefined
type CoincidingRow = {
  id: string
  request_type: string
  status: string
  start_date: string
  end_date: string | null
  employees: EmbeddedEmployee
}

function embeddedFullName(emp: EmbeddedEmployee): string | null {
  if (!emp) return null
  if (Array.isArray(emp)) return emp[0]?.full_name ?? null
  return emp.full_name ?? null
}

function Tile({ label, value, sub, tone = 'neutral' }: { label: string; value: string; sub?: string; tone?: 'good' | 'warn' | 'bad' | 'neutral' }) {
  const tones = {
    good: 'text-emerald-700',
    warn: 'text-amber-700',
    bad: 'text-rose-700',
    neutral: 'text-slate-900',
  } as const
  return (
    <div className="px-3 py-2 bg-white border border-slate-200 rounded-md">
      <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500">{label}</div>
      <div className={`text-base font-bold ${tones[tone]}`}>{value}</div>
      {sub && <div className="text-[10px] text-slate-400 mt-0.5">{sub}</div>}
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between border-t border-amber-100 first:border-t-0 pt-1 first:pt-0">
      <span className="text-slate-700">{label}</span>
      <span className="font-bold text-amber-700">{value}</span>
    </div>
  )
}
