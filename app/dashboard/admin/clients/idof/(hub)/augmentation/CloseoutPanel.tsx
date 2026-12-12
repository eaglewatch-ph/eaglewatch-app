'use client'

// app/dashboard/admin/clients/idof/(hub)/augmentation/CloseoutPanel.tsx
//
// Closeout panel for an "awaiting_closeout" augmentation report (PR5b Task
// 5b-13) — mounted inside AugmentationExpandedPanel.tsx. Loads the
// planned-vs-DTR comparison on mount via the thin server action
// getCloseoutComparisonAction (the expanded panel is 'use client', so it
// cannot call the server-only reader lib/augmentation/closeout-data.ts
// directly — this is the boundary crossing point, and it carries only plain
// JSON-serializable data, never a function).
//
// Two rendering paths:
//   - Augmentation kind: shows "N of M planned days matched" + compact
//     matched/missed/extra lists. Exact match → one-click confirm. Mismatch →
//     a date input (pre-filled to the last matched day, or end_date) to
//     trim/extend before completing.
//   - Reduction kind: no guard/DTR concept (the "plan" is a planned absence,
//     not a presence) — a plain confirm button, no comparison UI.
//
// Pattern mirrors EndEarlyControl.tsx: useTransition + positional-arg action
// call, `{ ok } | { error }` narrowing, a safe refresh on success.

import { useEffect, useState, useTransition } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import Link from 'next/link'
import { toast } from 'sonner'
import { getCloseoutComparisonAction, closeoutAugmentation } from './augmentation-actions'
import type { CloseoutComparisonResult } from '@/lib/augmentation/closeout-data'
import { closeoutZeroMatchState } from '@/lib/augmentation/closeout-ack'
import { fmtDateRangeParts } from '@/lib/movements/format'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

function DayList({ label, days, tone }: { label: string; days: string[]; tone: 'ok' | 'warn' | 'extra' }) {
  if (days.length === 0) return null
  const toneClass =
    tone === 'ok' ? 'text-emerald-700' : tone === 'warn' ? 'text-red-700' : 'text-amber-700'
  return (
    <div className="text-xs">
      <span className={`font-medium ${toneClass}`}>{label} ({days.length}): </span>
      <span className="text-gray-600">{days.join(', ')}</span>
    </div>
  )
}

/** Distinct from DayList: a "Short" day has REAL DTR evidence (correct
 *  shift, closed hours) but the guard rendered fewer hours than the report
 *  planned — surfaced separately from "Missed" (no usable evidence at all)
 *  so an admin doesn't read "0 short" as "0 evidence". */
function ShortHoursList({ days }: { days: { date: string; renderedHours: number; plannedHours: number }[] }) {
  if (days.length === 0) return null
  return (
    <div className="text-xs">
      <span className="font-medium text-amber-700">Short ({days.length}): </span>
      <span className="text-gray-600">
        {days.map((d) => `${d.date} (${d.renderedHours}h/${d.plannedHours}h)`).join(', ')}
      </span>
    </div>
  )
}

export default function CloseoutPanel({
  reportId,
  reportDate,
  endDate,
  detachmentId,
}: {
  reportId: string
  reportDate: string
  endDate: string | null
  detachmentId: string
}) {
  const safeRefresh = useSafeRefresh()
  const [data, setData] = useState<CloseoutComparisonResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [finalEndDate, setFinalEndDate] = useState<string>(endDate ?? reportDate)
  const [zeroMatchAck, setZeroMatchAck] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    // Opens on page load via ?row=: not before the page has finished streaming
    // in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (cancelled ? null : getCloseoutComparisonAction(reportId))).then((res) => {
      if (cancelled || !res) return
      if ('error' in res) {
        setLoadError(res.error)
        setLoading(false)
        return
      }
      setData(res.data)
      const lastMatched = res.data.comparison.matched[res.data.comparison.matched.length - 1]
      setFinalEndDate(lastMatched ?? res.data.report.endDate)
      setZeroMatchAck(false)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [reportId])

  function handleConfirm(chosenEndDate?: string) {
    setActionError(null)
    startTransition(async () => {
      const r = await closeoutAugmentation(reportId, chosenEndDate, { acknowledgeZeroMatch: zeroMatchAck })
      if ('error' in r) {
        setActionError(r.error)
        toast.error(r.error, { duration: 5000 })
        return
      }
      toast.success('Report closed out.')
      await safeRefresh({ startTransition })
    })
  }

  if (loading) {
    return <p className="text-xs text-amber-700">Loading closeout comparison…</p>
  }
  if (loadError || !data) {
    return <p className="text-xs text-red-600">{loadError ?? 'Failed to load closeout data.'}</p>
  }

  // ── Temporary reduction: no guard / DTR concept — plain confirm. ──────────
  if (data.isReduction) {
    return (
      <div className="space-y-2">
        <p className="text-amber-900">
          Temporary reduction period ended. Confirm to close this report out.
        </p>
        {actionError && <p className="text-xs text-red-600">{actionError}</p>}
        <button
          type="button"
          disabled={pending}
          onClick={() => handleConfirm()}
          className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded-md font-medium disabled:opacity-50 bg-emerald-600 hover:bg-emerald-700 text-white')}
        >
          {pending ? 'Confirming…' : 'Confirm closeout'}
        </button>
      </div>
    )
  }

  // ── Augmentation: planned-vs-DTR comparison. ───────────────────────────────
  const { comparison } = data
  const { dateRange } = fmtDateRangeParts(data.report.reportDate, data.report.endDate)
  // Mirrors the server's own gate exactly (closeoutAugmentation's
  // `changesEndDate`) — never a "has the input been touched" flag. See
  // lib/augmentation/closeout-ack.ts for why a touched-then-reverted date
  // must behave exactly like an untouched one.
  const zeroMatchState = closeoutZeroMatchState({
    matchedCount: comparison.matchedCount,
    finalEndDate,
    reportEndDate: data.report.endDate,
    zeroMatchAck,
  })

  return (
    <div className="space-y-2">
      <p className="font-medium text-amber-900">
        {comparison.matchedCount} of {comparison.plannedCount} planned days matched
        {data.guardName ? ` — ${data.guardName}` : ''}
      </p>
      <p className="text-[11px] text-amber-700">Planned range: {dateRange}</p>

      <div className="space-y-1 pt-1">
        <DayList label="Matched" days={comparison.matched} tone="ok" />
        <ShortHoursList days={comparison.partial} />
        <DayList label="Missed" days={comparison.missed} tone="warn" />
        <DayList label="Extra (DTR beyond plan)" days={comparison.extra} tone="extra" />
      </div>

      {/* Shortcut: promote this temporary augmentation to a permanent IDOF
          line instead of just closing it out — e.g. a long-running
          augmentation that turned out to be a standing need. Lands on the
          "New Authorized Manhour" form prefilled from this report
          (post_type=permanent, start_date=today, no end_date, NOT
          report-owned). Reduction-kind reports never reach this branch —
          the isReduction check above returns early for them. */}
      <div className="pt-1">
        <Link
          href={`/dashboard/admin/clients/detachments/${detachmentId}/idofs/new?fromAugmentation=${reportId}`}
          className={cn(TAP_MD, 'inline-block text-xs px-3 py-1.5 rounded-md font-medium border border-indigo-300 bg-white text-indigo-700 hover:bg-indigo-50')}
        >
          Convert to permanent IDOF →
        </Link>
      </div>

      {actionError && <p className="text-xs text-red-600">{actionError}</p>}

      {comparison.isExactMatch ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => handleConfirm()}
          className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded-md font-medium disabled:opacity-50 bg-emerald-600 hover:bg-emerald-700 text-white')}
        >
          {pending ? 'Confirming…' : 'Confirm closeout'}
        </button>
      ) : (
        <div className="space-y-1.5 pt-1">
          <label className="block text-[11px] font-medium text-amber-800">
            Final end date (trim/extend to match actual DTR)
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="date"
              value={finalEndDate}
              min={data.report.reportDate}
              onChange={(e) => setFinalEndDate(e.target.value)}
              className={cn(TAP_MD, 'text-base md:text-xs rounded border-gray-300 py-1')}
            />
            <button
              type="button"
              disabled={pending || !zeroMatchState.canComplete}
              onClick={() => handleConfirm(finalEndDate)}
              className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded-md font-medium disabled:opacity-50 bg-amber-600 hover:bg-amber-700 text-white')}
            >
              {pending ? 'Completing…' : 'Complete'}
            </button>
          </div>

          {/* Zero matched days: the pre-filled end date is a no-op default
              (nothing was actually trimmed), and completing as-is would send
              accounting a "Verified 0/N" billing notice
              (lib/augmentation/notify.ts:sendAugmentationCloseoutSummary) with
              no real evidence behind it. Require the admin to make an actual
              choice — pick a real end date, or explicitly say they mean it —
              before Complete is clickable. */}
          {zeroMatchState.showAckBlock && (
            <div className="rounded-md border border-red-200 bg-red-50 p-2 space-y-1.5">
              <p className="text-[11px] text-red-800">
                Zero planned days have matching DTR evidence. Completing now will tell accounting
                “Verified 0/{comparison.plannedCount} planned days.” Pick a final end date above,
                or confirm you mean to close this out with no evidence.
              </p>
              <label className="flex items-center gap-1.5 text-[11px] text-red-800">
                <input
                  type="checkbox"
                  className={cn(TAP_MD, 'size-4 align-middle accent-red-600')}
                  checked={zeroMatchAck}
                  onChange={(e) => setZeroMatchAck(e.target.checked)}
                />
                I understand no planned days matched DTR and want to close this out anyway.
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
