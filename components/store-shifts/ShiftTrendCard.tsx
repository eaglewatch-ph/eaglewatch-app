'use client'
// Trend chart + period summary for the Dashboard (spec §5). History is the
// nightly snapshot table; the "(live)" point is buildSnapshotRows over today's
// rollup — same unit for every series. Gaps are gaps (connectNulls=false).
import { useMemo, useState } from 'react'
import { TrendingUp } from 'lucide-react'
import { HealthLineChart, type HealthLineChartRow } from '@/components/dashboard/charts/HealthLineChart'
import { Button } from '@/components/ui/button'
import { useUrlParams } from '@/lib/use-url-params'
import { formatShortDatePHT, formatRangeLabel } from '@/lib/store-shifts/date-range'
import {
  buildTrendDays, changeTone, authHistoryNote, vacancyHistoryNote, fitDomain, summarizeSeries, trendRegions, type TrendMetric,
} from '@/lib/store-shifts/trend-series'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { SectionCard } from './SectionCard'

export interface TrendSeriesDef { metric: TrendMetric; label: string; color: string }
export interface TrendViewDef { key: string; label: string; series: TrendSeriesDef[]; integer: boolean; authHistory?: boolean; vacancyHistory?: boolean }

const CHANGE_TONE_CLASS = { good: 'text-emerald-700', bad: 'text-red-700', neutral: '' } as const

const fmtVal = (n: number | null, integer: boolean) =>
  n == null ? '—' : n.toLocaleString('en-PH', { maximumFractionDigits: integer ? 0 : 2 })

export function ShiftTrendCard({
  trend, views, regionOrder, regionLabel = (r) => r, combinedLabel = 'All regions',
}: {
  trend: DashboardTrend
  views: TrendViewDef[]
  regionOrder: string[]
  regionLabel?: (r: string) => string
  /** the Combined (all-regions) option's text — Planet Sports calls its regions "areas" */
  combinedLabel?: string
}) {
  const { writeParams } = useUrlParams()
  const [viewKey, setViewKey] = useState(views[0].key)
  const [regionPick, setRegion] = useState('Combined')
  const view = views.find((v) => v.key === viewKey) ?? views[0]
  const regions = useMemo(() => trendRegions(trend.points, trend.live, regionOrder), [trend, regionOrder])
  // A new range can drop the picked region from the list — fall back rather
  // than render a <select> whose value matches no option.
  const region = regions.includes(regionPick) ? regionPick : 'Combined'
  const days = useMemo(() => buildTrendDays(trend.points, trend.live, trend.range, region), [trend, region])

  const rows: HealthLineChartRow[] = useMemo(() => days.map((d) => {
    const row: HealthLineChartRow = { label: d.live ? `${formatShortDatePHT(d.date)} (live)` : formatShortDatePHT(d.date) }
    for (const s of view.series) row[s.metric] = d.values[s.metric]
    return row
  }), [days, view])

  // Where auth history really starts, from the loaded data (nothing is hard-coded).
  const authNote = view.authHistory ? authHistoryNote(days, trend.range.from) : null
  const vacancyNote = view.vacancyHistory ? vacancyHistoryNote(trend.range.from) : null
  const hasData = days.some((d) => view.series.some((s) => d.values[s.metric] != null))
  const domain = fitDomain(days.flatMap((d) => view.series.map((s) => d.values[s.metric])))
  const summaries = view.series.map((s) => ({ s, sum: summarizeSeries(days, s.metric) }))
  const resetRange = () => writeParams((sp) => { sp.delete('from'); sp.delete('to') })

  return (
    <SectionCard
      icon={TrendingUp}
      title="Trend"
      hint={`Daily snapshots, ${formatRangeLabel(trend.range.from, trend.range.to)}. Accrues nightly; "(live)" is today's roster right now.`}
      action={
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Trend series" className="flex flex-wrap items-center gap-1">
            {views.map((v) => (
              <Button key={v.key} variant={v.key === view.key ? 'default' : 'outline'} size="sm" className={TAP_MD} aria-pressed={v.key === view.key} onClick={() => setViewKey(v.key)}>
                {v.label}
              </Button>
            ))}
          </div>
          {regions.length > 1 ? (
            <select aria-label="Trend region" value={region} onChange={(e) => setRegion(e.target.value)} className={`${TAP_SELECT_MD} rounded-md border border-input bg-white px-2 text-sm`}>
              {regions.map((r) => <option key={r} value={r}>{r === 'Combined' ? combinedLabel : regionLabel(r)}</option>)}
            </select>
          ) : null}
        </div>
      }
    >
      {!hasData ? (
        <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
          <TrendingUp className="size-6 text-gray-300" aria-hidden="true" />
          <p className="text-sm text-gray-500">
            {view.authHistory ? 'No authorized-guard history in this range yet — it is recorded nightly, and earlier days have none.'
              : (vacancyNote ?? 'No snapshots in this range.')}
          </p>
          <Button variant="outline" size="sm" className={TAP_MD} onClick={resetRange}>Reset to last 30 days</Button>
        </div>
      ) : (
        <div className="space-y-3 p-4">
          <HealthLineChart
            rows={rows}
            xKey="label"
            series={view.series.map((s) => ({ dataKey: s.metric, label: s.label, color: s.color }))}
            height={200}
            connectNulls={false}
            yDomain={domain ?? undefined}
            yInteger={view.integer}
            minTickGap={16}
          />
          {/* Describes the selected range only; null when it already opens on stamped data. */}
          {(authNote ?? vacancyNote) && <p className="text-xs text-gray-400">{authNote ?? vacancyNote}</p>}
          {/* Period summary — selected region, every series in this view. */}
          <div className="overflow-x-auto">
            <table className="min-w-full text-xs">
              <caption className="sr-only">Period summary</caption>
              <thead>
                <tr className="text-left text-gray-500">
                  <th scope="col" className="py-1 pr-3 font-medium">Series</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Start → end</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Change</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Average</th>
                  <th scope="col" className="py-1 pr-3 text-right font-medium">Min</th>
                  <th scope="col" className="py-1 text-right font-medium">Max</th>
                </tr>
              </thead>
              <tbody>
                {summaries.map(({ s, sum }) => (
                  <tr key={s.metric} className="border-t border-gray-100 tabular-nums text-gray-700">
                    <td className="py-1 pr-3 text-left font-medium">{s.label}</td>
                    <td className="py-1 pr-3 text-right">
                      {sum.first && sum.last ? `${fmtVal(sum.first.value, view.integer)} → ${fmtVal(sum.last.value, view.integer)}${sum.last.live ? ' (live)' : ''}` : '—'}
                    </td>
                    <td className={`py-1 pr-3 text-right ${CHANGE_TONE_CLASS[changeTone(s.metric, sum.change)]}`}>
                      {sum.change == null ? '—' : `${sum.change > 0 ? '+' : ''}${fmtVal(sum.change, view.integer)}`}
                    </td>
                    <td className="py-1 pr-3 text-right">{sum.avg == null ? '—' : `${fmtVal(sum.avg, false)} (avg of ${sum.days} day${sum.days === 1 ? '' : 's'})`}</td>
                    <td className="py-1 pr-3 text-right">{fmtVal(sum.min, view.integer)}</td>
                    <td className="py-1 text-right">{fmtVal(sum.max, view.integer)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </SectionCard>
  )
}
