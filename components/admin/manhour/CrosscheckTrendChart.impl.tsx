'use client'
import { Area, AreaChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent, ChartLegend, ChartLegendContent } from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import type { Series, Metric, GroupBy } from '@/lib/manhour/crosscheck-trend'
import { halfMonthLabel } from '@/lib/manhour/crosscheck-trend'

const PALETTE = ['hsl(var(--chart-1))', 'hsl(var(--chart-2))', 'hsl(var(--chart-3))', 'hsl(var(--chart-4))', 'hsl(var(--chart-5))']
const ALL_COLOR = '#111827'

export function CrosscheckTrendChart({
  series, buckets, metric, groupBy,
}: {
  series: Series[]
  buckets: string[]
  metric: Metric
  groupBy: GroupBy
}) {
  // Stable sort for rendering order; no internal truncation — caller decides which series to plot.
  const ranked = [...series].sort((a, b) => {
    if (a.groupKey === '__all__') return -1
    if (b.groupKey === '__all__') return 1
    return latestVal(b, metric) - latestVal(a, metric)
  })
  if (ranked.length === 0) {
    return <div className="flex h-64 items-center justify-center text-sm text-gray-500">No data for the current filters.</div>
  }

  // Wide rows: one object per bucket with a key per series.
  const rows = buckets.map((b) => {
    const row: Record<string, string | number | null> = { bucket: halfMonthLabel(b) }
    for (const s of ranked) {
      const p = s.points.find((pt) => pt.bucketKey === b)
      row[s.groupKey] = p ? (metric === 'count' ? p.count : p.rate) : null
    }
    return row
  })

  // Palette: __all__ gets the dark combined color; others cycle through the chart palette.
  let paletteIdx = 0
  const config: ChartConfig = Object.fromEntries(
    ranked.map((s) => {
      if (s.groupKey === '__all__') {
        return [s.groupKey, { label: s.label, color: ALL_COLOR }]
      }
      const color = PALETTE[paletteIdx % PALETTE.length]
      paletteIdx++
      return [s.groupKey, { label: s.label, color }]
    }),
  )
  const stacked = groupBy === 'status'

  return (
    <ChartContainer config={config} className="h-72 w-full">
      {stacked ? (
        <AreaChart data={rows} margin={{ left: 4, right: 8, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} fontSize={11} />
          <YAxis tickLine={false} axisLine={false} width={32} fontSize={11} />
          <ChartTooltip content={<ChartTooltipContent />} />
          <ChartLegend content={<ChartLegendContent />} />
          {ranked.map((s) => (
            <Area key={s.groupKey} dataKey={s.groupKey} type="monotone"
                  stackId={s.groupKey === '__all__' ? undefined : '1'}
                  stroke={config[s.groupKey].color} fill={config[s.groupKey].color}
                  fillOpacity={s.groupKey === '__all__' ? 0 : 0.35}
                  strokeWidth={s.groupKey === '__all__' ? 3 : 1}
                  strokeDasharray={s.groupKey === '__all__' ? '5 3' : undefined} />
          ))}
        </AreaChart>
      ) : (
        <LineChart data={rows} margin={{ left: 4, right: 8, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="bucket" tickLine={false} axisLine={false} tickMargin={8} fontSize={11} />
          <YAxis tickLine={false} axisLine={false} width={32} fontSize={11} />
          <ChartTooltip content={<ChartTooltipContent />} />
          <ChartLegend content={<ChartLegendContent />} />
          {ranked.map((s) => (
            <Line key={s.groupKey} dataKey={s.groupKey} type="monotone"
                  stroke={config[s.groupKey].color}
                  strokeWidth={s.groupKey === '__all__' ? 3 : 2}
                  strokeDasharray={s.groupKey === '__all__' ? '5 3' : undefined}
                  dot={false} connectNulls />
          ))}
        </LineChart>
      )}
    </ChartContainer>
  )
}

function latestVal(s: Series, metric: Metric): number {
  for (let i = s.points.length - 1; i >= 0; i--) {
    const v = metric === 'count' ? s.points[i].count : s.points[i].rate
    if (v !== null) return v
  }
  return 0
}
