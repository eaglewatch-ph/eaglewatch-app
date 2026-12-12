'use client'
// Sent per PHT day: backlog and new UIRs as two stacked bars (blue / teal, distinguishable without colour by the legend and
// the table twin), failed attempts as red dots on top. Same recharts wrappers as the UIR statistics charts.
import { Bar, CartesianGrid, ComposedChart, Line, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart'

export type McdoDailyRow = { day: string; label: string; backlog: number; new: number; failed: number }

const CONFIG: ChartConfig = {
  backlog: { label: 'Backlog sent', color: '#2563eb' },
  new: { label: 'New UIRs sent', color: '#0f766e' },
  failed: { label: 'Failed attempts', color: '#b91c1c' },
}

export function McdoDailyChart({ rows, height = 240 }: { rows: McdoDailyRow[]; height?: number }) {
  if (rows.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No data</div>
  return (
    <ChartContainer config={CONFIG} style={{ height }} className="w-full">
      <ComposedChart data={rows} margin={{ top: 12, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={10} interval={2} />
        <YAxis tickLine={false} axisLine={false} fontSize={10} width={36} allowDecimals={false} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />
        <Bar dataKey="backlog" stackId="sent" fill={CONFIG.backlog.color} isAnimationActive={false} />
        <Bar dataKey="new" stackId="sent" fill={CONFIG.new.color} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        <Line dataKey="failed" stroke="none" isAnimationActive={false}
          dot={(p: { cx?: number; cy?: number; payload?: McdoDailyRow; index?: number }) =>
            p.payload && p.payload.failed > 0 && p.cx !== undefined && p.cy !== undefined
              ? <circle key={p.index} cx={p.cx} cy={p.cy} r={4} fill={CONFIG.failed.color} stroke="#fff" strokeWidth={1} />
              : <g key={p.index} />} />
      </ComposedChart>
    </ChartContainer>
  )
}
