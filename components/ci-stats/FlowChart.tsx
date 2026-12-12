// New vs resolved per period with the open-at-end line (replaces UIR's waterfall).
'use client'
import { useMemo } from 'react'
import { HealthBarChart, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { HealthLineChart } from '@/components/dashboard/charts/HealthLineChart'
import { ChartCard } from '@/components/stats/ChartCard'
import { bucketLabel } from '@/lib/uir-stats/series'
import { FLOW_SERIES, FLOW_BAR_KEYS, flowBarDrill, type FlowSeriesKey } from '@/lib/ci-stats/flow-bars'
import { fmtInt } from '@/lib/ci-stats/format'
import type { CiDrill } from '@/lib/ci-stats/view'
import type { CiStatsResult, GroupBy } from '@/lib/ci-stats/types'

const SERIES_COLOR: Record<FlowSeriesKey, string> = { new: '#b45309', resolved: '#047857', open: '#1d4ed8' }

export function FlowChart({ flow, by, onViewAll, onDrill, showTable, onToggleTable }: {
  flow: CiStatsResult['resolution']['flow']
  by: GroupBy
  onViewAll?: (id: string) => void
  /** Opens the drawer already drilled to one bar. Without it the bars stay static. */
  onDrill?: (card: string, drill: CiDrill[]) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  // `bucket` rides along so a clicked bar can be mapped back to its KEY rather than to the
  // label drawn on the axis — two buckets share a label whenever the window outruns the
  // grouping ("15 Jul" repeats once a year).
  const rows = flow.map((f) => ({ label: bucketLabel(f.bucket, by), bucket: f.bucket, new: f.new, resolved: f.resolved, open: f.open_at_end }))
  const table = { columns: ['Period', 'New', 'Resolved', 'Open at end'], rows: rows.map((r) => [r.label, r.new, r.resolved, r.open]) }
  const totalNew = rows.reduce((a, r) => a + r.new, 0)
  const totalResolved = rows.reduce((a, r) => a + r.resolved, 0)
  const openAtEnd = rows[rows.length - 1]?.open ?? 0

  // The chart is always at drill level 0 — it is drawn on the dashboard, not inside the
  // drawer — so the trail is empty and every bar is offered. The drawer passes its own
  // trail to the same helper, which is what keeps the two from drifting apart.
  const barActivate = useMemo(() => {
    if (!onDrill) return undefined
    return (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) => {
      const key = bar.dataKey as FlowSeriesKey
      // Only a series this card DRAWS AS A BAR is a control. `flowBarDrill` would happily
      // hand back `open`'s trail — the drawer row uses exactly that — but the line's
      // marks are 4px dots, so the chart withdraws it here rather than in the mapping.
      if (!(FLOW_BAR_KEYS as readonly string[]).includes(key)) return null
      const bucket = String(bar.row.bucket ?? '')
      if (!bucket) return null
      const drill = flowBarDrill(key, bucket)
      if (!drill) return null
      const label = FLOW_SERIES.find((s) => s.key === key)?.label ?? key
      return {
        announce: `${label} in ${bar.category}, ${fmtInt(bar.value)} CIs. Open the list.`,
        onSelect: () => onDrill('flow', drill),
      }
    }
  }, [onDrill])

  return (
    <ChartCard id="flow" title={`New vs resolved per ${by}`} tag="client" hint={<span>bars = new and resolved · line = open at the end of the period</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="No periods in this view."
      summary={`Over ${rows.length} period${rows.length === 1 ? '' : 's'}: ${fmtInt(totalNew)} new, ${fmtInt(totalResolved)} resolved; ${fmtInt(openAtEnd)} open at the end of the last period.${onDrill ? ' Each new and resolved bar opens the cases behind it; the open-at-end line is not a control — its own row under "View all" is.' : ''}`}>
      {/* Deliberately NOT wrapped in `role="img"`, which the card carried before its bars
          became controls: that role declares its whole subtree presentational, and a
          focusable control inside one is a contradiction — it can be tabbed to and not
          read. The card says the same thing twice over without it: the sr-only `summary`
          above (which now carries the totals the aria-label used to) and the "Show as
          table" twin. Same shape as the UIR waterfall card, whose bars are controls too. */}
      <div className="grid gap-2">
        <HealthBarChart rows={rows} xKey="label"
          series={FLOW_BAR_KEYS.map((k) => ({ dataKey: k, label: FLOW_SERIES.find((s) => s.key === k)!.label, color: SERIES_COLOR[k] }))}
          height={160} barActivate={barActivate} />
        <HealthLineChart rows={rows} xKey="label" series={[{ dataKey: 'open', label: 'Open at end', color: SERIES_COLOR.open }]} height={90} />
      </div>
    </ChartCard>
  )
}
