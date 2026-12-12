'use client'
// components/uir-stats/charts/Pareto.impl.tsx — bars per type (left axis) + cumulative share line
// (right axis, 0–100 %) + the 80 % reference. Colours: the type's risk code.
import { Bar, CartesianGrid, Cell, ComposedChart, Line, ReferenceLine, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart'

export type ParetoRow = { type: string; short: string; n: number; cum: number; color: string }
type Props = {
  rows: ParetoRow[]
  height?: number
  /** Series name for the bar (legend/tooltip). Defaults to 'UIRs' so every
   *  existing UIR call site renders unchanged — additive widening, never a
   *  fork (Critical Incident Statistics D12b passes 'Critical incidents'). */
  label?: string
}

const CUM_COLOR = '#111827'

export function Pareto({ rows, height = 240, label = 'UIRs' }: Props) {
  if (rows.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No data</div>
  const config: ChartConfig = { n: { label, color: '#2563eb' }, cum: { label: 'Cumulative %', color: CUM_COLOR } }
  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <ComposedChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="short" tickLine={false} axisLine={false} fontSize={10} interval={0} angle={-30} textAnchor="end" height={56} />
        <YAxis yAxisId="n" tickLine={false} axisLine={false} fontSize={10} width={32} allowDecimals={false} />
        <YAxis yAxisId="cum" orientation="right" domain={[0, 100]} tickFormatter={(v: number) => `${v}%`} tickLine={false} axisLine={false} fontSize={10} width={36} />
        <ChartTooltip content={<ChartTooltipContent labelKey="type" />} />
        <ReferenceLine yAxisId="cum" y={80} stroke="#6b7280" strokeDasharray="4 3" label={{ value: '80 %', position: 'insideTopRight', fontSize: 10, fill: '#6b7280' }} />
        <Bar yAxisId="n" dataKey="n" isAnimationActive={false} radius={[2, 2, 0, 0]}>
          {rows.map((r) => <Cell key={r.type} fill={r.color} />)}
        </Bar>
        <Line yAxisId="cum" type="monotone" dataKey="cum" stroke={CUM_COLOR} strokeWidth={2} dot={{ r: 2 }} isAnimationActive={false} />
      </ComposedChart>
    </ChartContainer>
  )
}
