'use client'
// components/admin/movements/DeploymentTrendChart.impl.tsx — per-day
// deployments trend. Chart-level onClick (activeLabel) → day drill-down.
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'

const CHART_CONFIG: ChartConfig = { total: { label: 'Deployments', color: 'hsl(var(--chart-2))' } }

export type DeploymentTrendDatum = { date: string; total: number }

export function DeploymentTrendChart({ data, onDayClick }: {
  data: DeploymentTrendDatum[]
  onDayClick?: (date: string) => void
}) {
  return (
    <ChartContainer config={CHART_CONFIG} className="h-48 w-full">
      <LineChart
        data={data}
        margin={{ left: 4, right: 8, top: 8 }}
        onClick={(state) => {
          const date = typeof state?.activeLabel === 'string' ? state.activeLabel : null
          if (!date || !onDayClick) return
          const point = data.find((d) => d.date === date)
          if (point && point.total > 0) onDayClick(date)
        }}
        className={onDayClick ? 'cursor-pointer' : undefined}
      >
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="date" tickLine={false} axisLine={false} tickMargin={8} fontSize={10}
          tickFormatter={(d: string) => d.slice(5)}  /* MM-DD; plain string slice, tz-safe */
          minTickGap={16}
        />
        <YAxis tickLine={false} axisLine={false} width={32} fontSize={11} allowDecimals={false} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <Line type="monotone" dataKey="total" stroke="var(--color-total)" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
      </LineChart>
    </ChartContainer>
  )
}
