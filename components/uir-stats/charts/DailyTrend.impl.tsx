'use client'
// components/uir-stats/charts/DailyTrend.impl.tsx — daily bars (faded), 7-day average line,
// optional previous-period ghost line, and marker reference lines (site go-lives).
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart'

export type DailyTrendRow = { day: string; label: string; n: number; avg7: number; prev: number | null }
export type DailyMarker = { label: string; name: string }

type Props = { rows: DailyTrendRow[]; markers: DailyMarker[]; hasPrev: boolean; height?: number }

const CONFIG: ChartConfig = {
  n: { label: 'UIRs that day', color: '#bfdbfe' },
  avg7: { label: '7-day average', color: '#2563eb' },
  prev: { label: 'Previous period', color: '#9ca3af' },
}

export function DailyTrend({ rows, markers, hasPrev, height = 240 }: Props) {
  if (rows.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No data</div>
  // recharts silently drops ticks it cannot fit; a 180-day series wants auto-skip,
  // a 30-day one can show every 3rd day.
  const interval = rows.length <= 45 ? 2 : 'preserveStartEnd'
  return (
    <ChartContainer config={CONFIG} style={{ height }} className="w-full">
      <ComposedChart data={rows} margin={{ top: 12, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={10} interval={interval} />
        <YAxis tickLine={false} axisLine={false} fontSize={10} width={32} allowDecimals={false} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />
        <Bar dataKey="n" fill={CONFIG.n.color} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        <Line type="monotone" dataKey="avg7" stroke={CONFIG.avg7.color} strokeWidth={2} dot={false} isAnimationActive={false} />
        {hasPrev && <Line type="monotone" dataKey="prev" stroke={CONFIG.prev.color} strokeWidth={1.5} strokeDasharray="4 3" dot={false} connectNulls={false} isAnimationActive={false} />}
        {markers.map((m) => (
          <ReferenceLine key={`${m.label}-${m.name}`} x={m.label} stroke="#c2410c" strokeDasharray="3 3"
            label={{ value: m.name, position: 'insideTop', fontSize: 9, fill: '#c2410c' }} />
        ))}
      </ComposedChart>
    </ChartContainer>
  )
}
