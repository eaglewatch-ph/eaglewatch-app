'use client'
import { useMemo } from 'react'
import { HealthBarChart, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { ChartCard } from '@/components/stats/ChartCard'
import { bucketLabel } from '@/lib/uir-stats/series'
import { CCTV_PERIOD_SERIES, CCTV_PERIOD_LABEL, cctvPeriodBarDrill, type CctvPeriodKey } from '@/lib/ci-stats/period-bars'
import { fmtInt } from '@/lib/ci-stats/format'
import type { CiDrill } from '@/lib/ci-stats/view'
import type { CiStatsResult, GroupBy } from '@/lib/ci-stats/types'

const SERIES_COLOR: Record<CctvPeriodKey, string> = { requested: '#2563eb', given: '#15803d' }

export function CctvByPeriod({ rows, byType, by, onViewAll, onDrill, showTable, onToggleTable }: {
  rows: CiStatsResult['cctv']['by_period']
  byType: CiStatsResult['cctv']['by_type']
  by: GroupBy
  onViewAll?: (id: string) => void
  /** Opens the drawer already drilled to one bar. Without it the bars stay static. */
  onDrill?: (card: string, drill: CiDrill[]) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  // `bucket` rides along so a clicked bar maps back to its KEY rather than to the label
  // drawn on the axis — two buckets share a label whenever the window outruns the
  // grouping ("15 Jul" repeats once a year).
  const data = rows.map((r) => ({ label: bucketLabel(r.bucket, by), bucket: r.bucket, requested: r.requested, given: r.given }))
  const table = { columns: ['Period', 'Requested', 'Given to police'], rows: data.map((r) => [r.label, r.requested, r.given]) }
  const totalRequested = data.reduce((a, r) => a + r.requested, 0)
  const totalGiven = data.reduce((a, r) => a + r.given, 0)

  // Sorted HERE rather than trusted from the RPC. ci_stats' cctv.by_type does order by
  // requested desc today, but a slice(0,3) labelled "top types" that depends on an
  // ordering nothing in this file states is one ORDER BY away from quietly naming the
  // wrong three. Its sibling CctvByType sorts for the same reason.
  const topTypes = [...byType].sort((a, b) => b.requested - a.requested).slice(0, 3)

  // The chart is always at drill level 0 — it is drawn on the dashboard, not inside the
  // drawer — so the trail is empty and both series are offered. The drawer passes its own
  // trail to the same helper, which is what keeps the two from drifting apart.
  const barActivate = useMemo(() => {
    if (!onDrill) return undefined
    return (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) => {
      const key = bar.dataKey as CctvPeriodKey
      const bucket = String(bar.row.bucket ?? '')
      if (!bucket) return null
      const drill = cctvPeriodBarDrill(key, bucket)
      if (!drill) return null
      return {
        announce: `${CCTV_PERIOD_LABEL[key]} in ${bar.category}, ${fmtInt(bar.value)} CIs. Open the list.`,
        onSelect: () => onDrill('cctv_period', drill),
      }
    }
  }, [onDrill])

  return (
    <ChartCard id="cctv_period" title={`CCTV requested vs given per ${by}`} tag="client" hint={<span>top types: {topTypes.map((t) => `${t.type} ${t.requested}`).join(' · ')}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={data.length ? 'ready' : 'empty'} emptyText="No CCTV requests in this view."
      summary={`CCTV requests and hand-overs per ${by}, over ${data.length} period${data.length === 1 ? '' : 's'}: ${fmtInt(totalRequested)} requested, ${fmtInt(totalGiven)} given to police.${onDrill ? ' Each bar opens the cases behind it.' : ''}`}>
      {/* Deliberately NOT wrapped in `role="img"`, which this card carried before its bars
          became controls: that role declares its whole subtree presentational, and a
          focusable control inside one is a contradiction — it can be tabbed to and not
          read. The totals the aria-label used to carry are in the sr-only `summary` above,
          and the "Show as table" twin says the same thing a third time. Same shape as the
          CI flow card and the UIR waterfall, whose bars are controls too. */}
      <HealthBarChart rows={data} xKey="label" height={200}
        series={CCTV_PERIOD_SERIES.map((s) => ({ dataKey: s.key, label: s.label, color: SERIES_COLOR[s.key] }))}
        barActivate={barActivate} />
    </ChartCard>
  )
}
