'use client'
// components/dashboard/charts/HealthLineChart.tsx
// Recharts LineChart wrapped in the shadcn ChartContainer (spec §2.3 — never
// render bare recharts). Colors must be full 'hsl(var(--chart-N))' strings
// (bare var(--chart-N) renders BLACK — the PR1 smoke bug; don't regress).
// connectNulls=false renders honest gaps for sparse history series.

import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { niceYTicks, formatAxisTick, axisLabelWidth } from '@/lib/charts/nice-ticks'

export type HealthLineChartRow = Record<string, string | number | null>

export type LineSeries = {
  dataKey: string
  label: string
  /** Full color string, e.g. 'hsl(var(--chart-1))' */
  color: string
}

type Props = {
  rows: HealthLineChartRow[]
  xKey: string
  series: LineSeries[]
  height?: number
  connectNulls?: boolean
  /** Fitted Y domain (e.g. from fitDomain). Omitted → [0, dataMax] (legacy behaviour). */
  yDomain?: [number, number]
  /** Integer-valued series — never emit fractional ticks. */
  yInteger?: boolean
  /** Override the tick label. Default formats against the computed step. */
  yTickFormatter?: (v: number) => string
  /** Minimum px between X labels (recharts minTickGap). */
  minTickGap?: number
}

/** Axis text size: the design system's 12 px floor. recharts measures and wraps a label by its `style`, which needs the unit. */
const TICK_PX = 12
const TICK = { style: { fontSize: `${TICK_PX}px` } }

function dataMax(rows: HealthLineChartRow[], series: LineSeries[]): number {
  let m = 0
  for (const r of rows) for (const s of series) {
    const v = r[s.dataKey]
    if (typeof v === 'number' && Number.isFinite(v) && v > m) m = v
  }
  return m
}

export function HealthLineChart({ rows, xKey, series, height = 150, connectNulls = false, yDomain, yInteger = false, yTickFormatter, minTickGap = 5 }: Props) {
  if (rows.length === 0) {
    return (
      <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>
        No data
      </div>
    )
  }

  const nice = yDomain
    ? niceYTicks(yDomain[0], yDomain[1], { integer: yInteger })
    : niceYTicks(0, dataMax(rows, series) || 1, { integer: yInteger })
  const fmtY = yTickFormatter ?? ((v: number) => formatAxisTick(v, nice.step))
  const yWidth = axisLabelWidth(nice.ticks.map(fmtY))

  const config: ChartConfig = Object.fromEntries(
    series.map(s => [s.dataKey, { label: s.label, color: s.color }]),
  )
  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <LineChart data={rows} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey={xKey} tickLine={false} axisLine={false} fontSize={TICK_PX} tick={TICK} interval="preserveStartEnd" minTickGap={minTickGap} />
        <YAxis
          tickLine={false}
          axisLine={false}
          fontSize={TICK_PX}
          tick={TICK}
          width={yWidth}
          ticks={nice.ticks}
          domain={nice.domain}
          allowDataOverflow={false}
          tickFormatter={fmtY}
        />
        <ChartTooltip content={<ChartTooltipContent />} />
        {series.length > 1 && <ChartLegend content={<ChartLegendContent />} />}
        {series.map(s => (
          <Line
            key={s.dataKey}
            type="monotone"
            dataKey={s.dataKey}
            stroke={s.color}
            strokeWidth={2}
            // Small always-on dots: with connectNulls=false a non-null point
            // between two gaps draws NO segment — without a dot it's invisible
            // (sparse deployed-history series, or a 1-point first-day series).
            dot={{ r: 2, strokeWidth: 0, fill: s.color }}
            connectNulls={connectNulls}
            isAnimationActive={false}
          />
        ))}
      </LineChart>
    </ChartContainer>
  )
}
