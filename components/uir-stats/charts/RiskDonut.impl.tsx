'use client'
// components/uir-stats/charts/RiskDonut.impl.tsx — five slices max (B, R, O, G, none) with the total in the centre.
import { Cell, Pie, PieChart } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart'

export type DonutSlice = { key: string; label: string; value: number; color: string }
type Props = { slices: DonutSlice[]; total: number; size?: number }

export function RiskDonut({ slices, total, size = 160 }: Props) {
  const data = slices.filter((s) => s.value > 0)
  if (data.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height: size }}>No data</div>
  const config: ChartConfig = Object.fromEntries(slices.map((s) => [s.key, { label: s.label, color: s.color }]))
  return (
    <ChartContainer config={config} style={{ height: size, width: size }} className="mx-auto">
      <PieChart>
        <Pie data={data} dataKey="value" nameKey="label" innerRadius="58%" outerRadius="86%" paddingAngle={2} isAnimationActive={false} label={false}>
          {data.map((s) => <Cell key={s.key} fill={s.color} />)}
        </Pie>
        <text x="50%" y="50%" textAnchor="middle" dominantBaseline="middle" fontSize={20} fontWeight={700} className="fill-foreground">{total.toLocaleString('en-PH')}</text>
        <ChartTooltip content={<ChartTooltipContent nameKey="label" />} />
      </PieChart>
    </ChartContainer>
  )
}
