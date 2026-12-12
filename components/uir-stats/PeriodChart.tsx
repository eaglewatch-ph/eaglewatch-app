'use client'
import { useCallback, useMemo } from 'react'
import { HealthBarChart, type BarSeries, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { TAP_MD } from '@/lib/ui/tap-target'
import { RISK_BAND_HEX } from '@/types/reports'
import { bucketLabel, allBuckets } from '@/lib/uir-stats/series'
import { OTHER_TYPE_KEY, type Basis, type GroupBy, type UirStatsResult } from '@/lib/uir-stats/types'
import { fmtInt } from '@/lib/uir-stats/format'
import { periodBarDrill, periodSeries, PERIOD_CLIENT_CAP, PERIOD_MODES, type PeriodMode, type PeriodSeriesData } from '@/lib/uir-stats/period-bars'
import type { Drill } from '@/lib/uir-stats/view'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

const RESIDUAL_HEX = '#9ca3af'
// Six distinguishable colours plus the residual grey — the reason PERIOD_CLIENT_CAP is 6.
const PALETTE = ['#2563eb', '#0891b2', '#7c3aed', '#c2410c', '#15803d', '#be123c', RESIDUAL_HEX]
const STATUS_HEX: Record<string, string> = { pending: '#b45309', for_revision: '#6d28d9', approved: '#047857', rejected: '#be123c' }
const MODE_LABEL: Record<PeriodMode, string> = { status: 'By outcome', risk: 'By risk', type: 'By type', area: 'By area', client: 'By client' }

/** Per-mode colour, indexed off the stack's own key order so the legend, the bars and the
 *  "Show as table" twin cannot fall out of step. Presentation only — WHICH keys there are,
 *  what they are called and what each one drills to is lib/uir-stats/period-bars.ts. */
function colorFor(mode: PeriodMode, keys: string[]): (k: string) => string {
  if (mode === 'status') return (k) => STATUS_HEX[k] ?? RESIDUAL_HEX
  if (mode === 'risk') return (k) => (k === 'none' ? RESIDUAL_HEX : RISK_BAND_HEX[k as keyof typeof RISK_BAND_HEX])
  if (mode === 'type') return (k) => (k === OTHER_TYPE_KEY ? RESIDUAL_HEX : PALETTE[keys.indexOf(k)] ?? '#2563eb')
  if (mode === 'area') return (k) => PALETTE[keys.indexOf(k)] ?? RESIDUAL_HEX
  // client. NOT a modulo wrap: periodSeries caps the stack at PERIOD_CLIENT_CAP named
  // clients plus a residual, so every key has a colour of its own and the residual takes
  // the same grey the type tail does. The old line was `p[keys.indexOf(k) % p.length]`,
  // which drew the eighth client in the first client's colour.
  return (k) => (k === OTHER_TYPE_KEY ? RESIDUAL_HEX : PALETTE[keys.indexOf(k)] ?? RESIDUAL_HEX)
}

/**
 * The six blocks the stack is built from — the same set as `PeriodSeriesData`, spelled out
 * here rather than aliased because `npm run lint:stats-keys` reads a component's key needs
 * off a `Pick<UirStatsResult, …>` in the component's own file and cannot follow a named
 * alias through an import. The assertion under it is what keeps the two from drifting.
 */
type PeriodChartData = Pick<UirStatsResult, 'series_status' | 'series_risk' | 'series_type' | 'series_area' | 'series_client' | 'type_totals'>
const _sameBlocksAsTheStack: PeriodChartData extends PeriodSeriesData ? (PeriodSeriesData extends PeriodChartData ? true : never) : never = true
void _sameBlocksAsTheStack

export function PeriodChart({ result, by, basis, mode, onModeChange, showTable, onToggleTable, onViewAll, onDrill }: {
  result: PeriodChartData
  by: GroupBy
  /** The page basis. Only `periodBarDrill` reads it — a status the basis cannot express
   *  must not be offered as a control (lib/uir-stats/period-bars.ts). */
  basis: Basis
  /** Which way the stack is split. URL state, not local: the drawer reads the same value,
   *  so its rows can be the slices the bars are rather than bare periods. */
  mode: PeriodMode
  onModeChange: (m: PeriodMode) => void
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
  /** Opens the drawer already drilled to one segment. Without it the bars stay static. */
  onDrill?: (card: string, drill: Drill[]) => void
}) {
  const stack = useMemo(() => periodSeries(mode, result), [mode, result])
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
  // ("this outcome, in this bucket") and drilling it opens exactly the reports it counted,
  // so the figure recharts drew and the cohort the drawer opens are the same set. The hit
  // area has to be the mark for that to work — recharts hands every segment of a stacked
  // band the SAME full-height `background`, so taking it would pile four hit areas on one
  // another and the topmost would swallow every click (see BarActivation).
  //
  // Which segments are NOT controls, and why, lives in lib/uir-stats/period-bars.ts — the
  // same module the card test reads, so the chart cannot quietly start offering a bar the
  // drill cannot express.
  const barActivate = useMemo(() => {
    if (!onDrill) return undefined
    return (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) => {
      const bucket = String(bar.row.bucket ?? '')
      if (!bucket) return null
      const drill = periodBarDrill(stack, bar.dataKey, bucket, { basis })
      if (!drill) return null
      return {
        announce: `${labelFor(bar.dataKey)} in ${bar.category}, ${fmtInt(bar.value)} UIRs. Open the list.`,
        onSelect: () => onDrill('period', drill),
        hit: 'mark' as const,
      }
    }
  }, [onDrill, stack, basis, labelFor])

  const buckets = allBuckets(result.series_status)
  return (
    <ChartCard id="period" title={`UIRs per ${by}`} tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={buckets.length ? 'ready' : 'empty'}
      summary={`UIRs per ${by}, split by ${MODE_LABEL[mode].replace(/^By /, '')}, over ${buckets.length} period${buckets.length === 1 ? '' : 's'}: ${totals.map((t) => `${t.label} ${t.n}`).join(', ')}.${onDrill ? ' Each segment opens the reports behind it.' : ''}`}
      actions={
        <ToggleGroup type="single" value={mode} onValueChange={(v) => v && onModeChange(v as PeriodMode)} aria-label="Split by">
          {PERIOD_MODES.map((m) => <ToggleGroupItem key={m} value={m} className={`${TAP_MD} text-xs`}>{MODE_LABEL[m]}</ToggleGroupItem>)}
        </ToggleGroup>
      }>
      <HealthBarChart rows={rows} xKey="label" series={series} stacked height={240} mobileHeight={200} barActivate={barActivate} />
    </ChartCard>
  )
}
