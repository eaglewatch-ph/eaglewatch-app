'use client'
// components/dashboard/charts/HealthDonutChart.tsx
// Recharts PieChart donut for the Workforce Status card.
// 'use client' required — recharts is a client-only library.
// Receives plain serializable props (string colorKeys, not functions).

import { PieChart, Pie, Cell } from 'recharts'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
} from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import type { DonutSegment } from '@/lib/dashboard/health/types'

type Props = {
  segments: DonutSegment[]
  /** Center label value (active total count) */
  centerValue: number
}

const CHART_CONFIG: ChartConfig = {
  tier1: { label: 'I — In Process',       color: 'hsl(var(--chart-3))' },
  tier2: { label: 'II — Active',          color: 'hsl(var(--chart-1))' },
  tier3: { label: 'III — Temp Inactive',  color: 'hsl(var(--chart-4))' },
  tier4: { label: 'IV — Permanently Out', color: 'hsl(var(--chart-5))' },
}

export function HealthDonutChart({ segments, centerValue }: Props) {
  const nonZero = segments.filter(s => s.count > 0)
  if (nonZero.length === 0) {
    return (
      <div className="flex h-48 items-center justify-center text-sm text-gray-400">
        No data
      </div>
    )
  }

  const data = segments.map(s => ({
    name: s.label,
    value: s.count,
    colorKey: s.colorKey,
  }))

  return (
    <ChartContainer config={CHART_CONFIG} className="h-48 w-full">
      <PieChart>
        <Pie
          data={data}
          dataKey="value"
          nameKey="name"
          innerRadius="55%"
          outerRadius="80%"
          paddingAngle={2}
          label={false}
        >
          {data.map((entry) => (
            <Cell
              key={entry.colorKey}
              fill={CHART_CONFIG[entry.colorKey]?.color ?? 'hsl(var(--chart-2))'}
            />
          ))}
        </Pie>
        {/* Center label via foreignObject — shows active total */}
        <text
          x="50%"
          y="50%"
          textAnchor="middle"
          dominantBaseline="middle"
          className="fill-foreground text-xl font-bold"
          fontSize={22}
          fontWeight={700}
        >
          {centerValue.toLocaleString()}
        </text>
        <ChartTooltip content={<ChartTooltipContent />} />
        <ChartLegend content={<ChartLegendContent />} />
      </PieChart>
    </ChartContainer>
  )
}
