'use client'
import { useCallback, useMemo } from 'react'
import { HealthBarChart, type BarSeries, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { RISK_BAND_HEX } from '@/types/reports'
import { bucketLabel, allBuckets } from '@/lib/uir-stats/series'
import { OTHER_TYPE_KEY, type Basis, type GroupBy } from '@/lib/ci-stats/types'
import { STAGE_HEX, fmtInt } from '@/lib/ci-stats/format'
import { periodBarDrill, periodSeries, PERIOD_CLIENT_CAP, PERIOD_MODES, type PeriodMode, type PeriodSeriesData } from '@/lib/ci-stats/period-bars'
import type { CiDrill } from '@/lib/ci-stats/view'

const RESIDUAL_HEX = '#9ca3af'
// Six distinguishable colours plus the residual grey — the reason PERIOD_CLIENT_CAP is 6.
const PALETTE = ['#2563eb', '#0891b2', '#7c3aed', '#c2410c', '#15803d', '#be123c', RESIDUAL_HEX]
const MODE_LABEL: Record<PeriodMode, string> = { stage: 'Stage', risk: 'Risk code', type: 'Type', area: 'Area', client: 'Client' }

/** Per-mode colour, indexed off the stack's own key order so the legend, the bars and the
 *  "Show as table" twin cannot fall out of step. Presentation only — WHICH keys there are,
 *  what they are called and what each one drills to is lib/ci-stats/period-bars.ts. */
function colorFor(mode: PeriodMode, keys: string[]): (k: string) => string {
  if (mode === 'stage') return (k) => STAGE_HEX[k as keyof typeof STAGE_HEX]
  if (mode === 'risk') return (k) => RISK_BAND_HEX[k as keyof typeof RISK_BAND_HEX]
  if (mode === 'type') return (k) => (k === OTHER_TYPE_KEY ? RESIDUAL_HEX : PALETTE[keys.indexOf(k)] ?? '#2563eb')
  if (mode === 'area') return (k) => PALETTE[keys.indexOf(k)] ?? RESIDUAL_HEX
  // client. NOT a modulo wrap: periodSeries caps the stack at PERIOD_CLIENT_CAP named
  // clients plus a residual, so every key has a colour of its own and the residual takes
  // the same grey the type tail does.
  return (k) => (k === OTHER_TYPE_KEY ? RESIDUAL_HEX : PALETTE[keys.indexOf(k)] ?? RESIDUAL_HEX)
}

export function CiPeriodChart({ data, by, basis, mode, onModeChange, onViewAll, onDrill, showTable, onToggleTable }: {
  data: PeriodSeriesData
  by: GroupBy
  /** The page basis. Only `periodBarDrill` reads it — a stage the basis cannot express
   *  must not be offered as a control (lib/ci-stats/period-bars.ts). */
  basis: Basis
  /** Which way the stack is split. URL state, not local: the drawer reads the same value,
   *  so its rows can be the slices the bars are rather than bare periods. */
  mode: PeriodMode
  onModeChange: (m: PeriodMode) => void
  onViewAll?: (id: string) => void
  /** Opens the drawer already drilled to one segment. Without it the bars stay static. */
  onDrill?: (card: string, drill: CiDrill[]) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  const stack = useMemo(() => periodSeries(mode, data), [mode, data])
  const { rows, series, table, totals } = useMemo(() => {
    const { keys, label, rows: pivot } = stack
    const colorOf = colorFor(mode, keys)
    const rows = pivot.map((r) => ({ ...r, label: bucketLabel(r.bucket, by) }))
    const series: BarSeries[] = keys.map((k) => ({ dataKey: k, label: label(k), color: colorOf(k) }))
    const table: ChartTable = { columns: ['Period', ...keys.map(label), 'Total'], rows: pivot.map((r) => [bucketLabel(r.bucket, by), ...keys.map((k) => r[k]), keys.reduce((a, k) => a + r[k], 0)]) }
    const totals = keys.map((k) => ({ label: label(k), n: pivot.reduce((a, r) => a + r[k], 0) }))
    return { rows, series, table, totals }
  }, [stack, mode, by])
  // The legend's own wording, reused by the announce so a screen reader hears the same
  // name a sighted reader sees. Read off the stack, which is the single place it is built.
  const labelFor = useCallback((k: string) => stack.label(k), [stack])
  // Every SEGMENT is its own control, not the column: a segment is the narrower claim
  // ("this stage, in this bucket") and drilling it opens exactly the cases it counted, so
  // the figure recharts drew and the cohort the drawer opens are the same set. The hit
  // area has to be the mark for that to work — recharts hands every segment of a stacked
  // band the SAME full-height `background`, so taking it would pile three hit areas on
  // one another and the topmost would swallow every click (see BarActivation).
  //
  // Which segments are NOT controls, and why, lives in lib/ci-stats/period-bars.ts — the
  // same module the card test reads, so the chart cannot quietly start offering a bar the
  // drill cannot express.
  const barActivate = useMemo(() => {
    if (!onDrill) return undefined
    return (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) => {
      const bucket = String(bar.row.bucket ?? '')
      if (!bucket) return null
      const drill = periodBarDrill(stack, bar.dataKey, bucket, { basis })
      if (!drill) return null
      const label = labelFor(bar.dataKey)
      return {
        announce: `${label} in ${bar.category}, ${fmtInt(bar.value)} CIs. Open the list.`,
        onSelect: () => onDrill('period', drill),
        hit: 'mark' as const,
      }
    }
  }, [onDrill, stack, basis, labelFor])

  const buckets = allBuckets(data.series_stage)
  return (
    <ChartCard id="period" title={`Critical incidents per ${by}`} tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={buckets.length ? 'ready' : 'empty'} emptyText="No critical incidents match these filters."
      summary={`Critical incidents per ${by}, split by ${mode}, over ${buckets.length} period${buckets.length === 1 ? '' : 's'}: ${totals.map((t) => `${t.label} ${t.n}`).join(', ')}.${onDrill ? ' Each segment opens the cases behind it.' : ''}`}
      actions={<ToggleGroup type="single" value={mode} onValueChange={(v) => v && onModeChange(v as PeriodMode)} aria-label="Split by">
        {PERIOD_MODES.map((m) => <ToggleGroupItem key={m} value={m} className={TAP_MD}>{MODE_LABEL[m]}</ToggleGroupItem>)}
      </ToggleGroup>}>
      {/* Deliberately NOT wrapped in `role="img"`, which this card carried before its
          segments became controls: that role declares its whole subtree presentational,
          and a focusable control inside one is a contradiction — it can be tabbed to and
          not read. The per-series totals the aria-label used to carry are in the sr-only
          `summary` above, and the "Show as table" twin says it a third time. Same shape as
          the CI flow card and the UIR waterfall, whose bars are controls too. */}
      <HealthBarChart rows={rows} xKey="label" series={series} stacked height={220} barActivate={barActivate} />
    </ChartCard>
  )
}
