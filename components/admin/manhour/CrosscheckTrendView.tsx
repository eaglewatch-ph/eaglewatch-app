'use client'
import { useCallback, useMemo, useState, useTransition } from 'react'
import { CrosscheckTrendFilters } from './CrosscheckTrendFilters'
import { CrosscheckTrendChart } from './CrosscheckTrendChart'
import { CrosscheckMoversPanel } from './CrosscheckMoversPanel'
import { CrosscheckTrendTable } from './CrosscheckTrendTable'
import { CrosscheckEntityPicker } from './CrosscheckEntityPicker'
import {
  shapeSeries, computeMovers, enumerateHalfMonths, defaultWindow, windowDates,
  familyTypes, seriesToCsv, topSeries, combinedSeries,
} from '@/lib/manhour/crosscheck-trend'
import type {
  Family, GroupBy, Metric, TrendNumeratorRow, ObservedShiftsRow,
} from '@/lib/manhour/crosscheck-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { BIOMETRICS_AUDIT_PATH, biometricsForDetachmentHref } from '@/lib/manhour/biometrics-links'
import { formatDatePHT } from '@/lib/datetime/pht'

export type TrendFetchResult = {
  numerator: TrendNumeratorRow[]
  observed: ObservedShiftsRow[]
  labels: Record<string, string>
}
export type TrendFetchArgs = {
  from: string; to: string; violationTypes: string[] | null; groupBy: GroupBy; windowSize: number
}

export function CrosscheckTrendView({
  todayIso, initial, initialGroupBy, groupByOptions, fetcher, linkDetachmentsToBiometrics = false,
  initialWindowSize = 12, autoExtended = false, latestViolationDate = null,
}: {
  todayIso: string
  initial: TrendFetchResult
  initialGroupBy: GroupBy
  groupByOptions: GroupBy[]
  fetcher: (args: TrendFetchArgs) => Promise<TrendFetchResult>
  /** Admin only: detachment names link to that detachment's Biometrics Audit
   *  uploads. The supervisor portal leaves it off (it cannot open that page). */
  linkDetachmentsToBiometrics?: boolean
  /** Window the server rendered `initial` with (runInitialCrosscheckTrend). */
  initialWindowSize?: number
  /** True when the server widened an empty default window; shows a note. */
  autoExtended?: boolean
  /** Newest violation on record (YYYY-MM-DD) when the server found none even
   *  in the widened window; the empty state names it. */
  latestViolationDate?: string | null
}) {
  const [groupBy, setGroupBy] = useState<GroupBy>(initialGroupBy)
  const [family, setFamily] = useState<Family>('all')
  const [metric, setMetric] = useState<Metric>('count')
  const [windowSize, setWindowSize] = useState(initialWindowSize)
  const [data, setData] = useState<TrendFetchResult>(initial)
  const [busy, startTransition] = useTransition()
  const [selectedKeys, setSelectedKeys] = useState<string[] | null>(null)
  const [showTotal, setShowTotal] = useState(false)

  const latestKey = halfMonthKeyOf(todayIso)
  const { fromKey } = defaultWindow(latestKey, windowSize)
  const buckets = useMemo(() => enumerateHalfMonths(fromKey, latestKey), [fromKey, latestKey])

  const series = useMemo(
    () => shapeSeries({
      numerator: data.numerator, observed: data.observed, buckets,
      labelFor: (k) => data.labels[k] ?? k,
    }),
    [data, buckets],
  )
  const movers = useMemo(() => computeMovers(series, metric, 5), [series, metric])

  const sharedDenom = groupBy === 'violation_type' || groupBy === 'status'
  const defaultTop = useMemo(() => topSeries(series, metric, 8), [series, metric])
  const chosen = useMemo(
    () => selectedKeys === null ? defaultTop : series.filter((s) => selectedKeys.includes(s.groupKey)),
    [selectedKeys, defaultTop, series],
  )
  const displayed = useMemo(
    () => showTotal ? [combinedSeries(series, buckets, sharedDenom), ...chosen] : chosen,
    [showTotal, series, buckets, sharedDenom, chosen],
  )

  const refetch = useCallback((next: { groupBy: GroupBy; family: Family; windowSize: number }) => {
    const lk = halfMonthKeyOf(todayIso)
    const { fromKey: fk } = defaultWindow(lk, next.windowSize)
    const { from, to } = windowDates(fk, lk, todayIso)
    // Reset entity picker when server-relevant filters change — entity set will change.
    setSelectedKeys(null)
    startTransition(async () => {
      const res = await fetcher({
        from, to, violationTypes: familyTypes(next.family), groupBy: next.groupBy, windowSize: next.windowSize,
      })
      setData(res)
    })
  }, [fetcher, todayIso])

  const onChange = (patch: Partial<{ groupBy: GroupBy; family: Family; metric: Metric; windowSize: number }>) => {
    const next = { groupBy, family, windowSize, ...patch }
    if (patch.groupBy !== undefined) setGroupBy(patch.groupBy)
    if (patch.family !== undefined) setFamily(patch.family)
    if (patch.metric !== undefined) { setMetric(patch.metric); return } // metric is client-only; no reset
    if (patch.windowSize !== undefined) setWindowSize(patch.windowSize)
    if (patch.groupBy !== undefined || patch.family !== undefined || patch.windowSize !== undefined) {
      refetch({ groupBy: next.groupBy, family: next.family, windowSize: next.windowSize })
    }
  }

  const downloadCsv = () => {
    const csv = seriesToCsv([combinedSeries(series, buckets, sharedDenom), ...series], buckets)
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `crosscheck-trend-${groupBy}-${metric}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const hrefFor = linkDetachmentsToBiometrics && groupBy === 'detachment'
    ? biometricsForDetachmentHref
    : undefined

  const coupledEmpty = family === 'coupled' && data.numerator.length === 0
  const totallyEmpty = data.numerator.length === 0 && family !== 'coupled'

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CrosscheckTrendFilters
          groupBy={groupBy} family={family} metric={metric} windowSize={windowSize}
          groupByOptions={groupByOptions} busy={busy} onChange={onChange}
        />
        <button type="button" onClick={downloadCsv}
          className={cn('h-8 rounded-md border border-gray-200 px-3 text-xs text-gray-700 hover:bg-gray-50', TAP_MD)}>
          Export CSV
        </button>
      </div>

      {autoExtended && windowSize === initialWindowSize && (
        <p className="rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-800 ring-1 ring-sky-200">
          No violations in the last 12 half-months, so this shows the last {initialWindowSize}.
        </p>
      )}
      {coupledEmpty && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
          Crosscheck (coupled) has no data yet — DAR adoption is ramping. Switch the family filter to &quot;All&quot; to see
          biometric violations recorded so far.
        </p>
      )}
      {totallyEmpty ? (
        <div className="rounded-lg border border-dashed border-gray-300 p-8 text-center text-sm text-gray-500">
          No biometric violations in this window.
          {latestViolationDate && ` The most recent one on record is from ${formatDatePHT(latestViolationDate)}.`}
          {/* Only admins can open Biometrics Audit — the supervisor portal reuses this view. */}
          {linkDetachmentsToBiometrics && (
            <>
              {' '}Upload biometric data on the{' '}
              {/* tap-ok: running text with sentence on both sides — "…on the [link] page." —
                  this is prose, not a standalone CTA/tab/row link. */}
              <a className="text-indigo-600 underline" href={BIOMETRICS_AUDIT_PATH}>Biometrics Audit</a> page.
            </>
          )}
        </div>
      ) : (
        <>
          <CrosscheckMoversPanel improved={movers.improved} regressed={movers.regressed} metric={metric} hrefFor={hrefFor} />
          <div className="flex flex-wrap items-center gap-2">
            <CrosscheckEntityPicker
              entities={series.map((s) => ({ key: s.groupKey, label: s.label }))}
              selected={selectedKeys ?? defaultTop.map((s) => s.groupKey)}
              onChange={setSelectedKeys}
            />
            <button
              type="button"
              onClick={() => setShowTotal((v) => !v)}
              className={`h-8 rounded-md border px-3 text-xs transition-colors ${
                showTotal
                  ? 'border-gray-900 bg-gray-900 text-white'
                  : 'border-gray-200 text-gray-700 hover:bg-gray-50'
              } ${TAP_MD}`}
            >
              Overall total
            </button>
            {selectedKeys === null && series.length > 8 && (
              <span className="text-xs text-gray-400">
                Showing top 8 of {series.length} — pick sites to focus.
              </span>
            )}
          </div>
          <CrosscheckTrendChart series={displayed} buckets={buckets} metric={metric} groupBy={groupBy} />
          <CrosscheckTrendTable series={series} buckets={buckets} metric={metric} hrefFor={hrefFor} />
        </>
      )}
    </div>
  )
}

function halfMonthKeyOf(iso: string): string {
  const [y, m, d] = iso.split('-')
  return `${y}-${m}-${Number(d) <= 15 ? 'H1' : 'H2'}`
}
