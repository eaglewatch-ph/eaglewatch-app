// app/dashboard/admin/human-resources/experience/CohortRetentionChart.impl.tsx
'use client'
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import type { CohortChartRow } from '@/lib/experience/cohorts'

export function CohortRetentionChart({ rows, height = 240 }: { rows: CohortChartRow[]; height?: number }) {
  if (rows.length === 0) {
    return <div className="flex items-center justify-center text-sm text-muted-foreground" style={{ height }}>No hire-date data.</div>
  }
  // chart-3 (dark blue-teal, informational) — matches the Experience
  // Distribution panel's convention: a neutral headcount-shaped metric, not a
  // "bad" one, so it keeps clear of the chart-1 (red) loss semantic used
  // elsewhere on this page.
  const config: ChartConfig = { pct: { label: 'Retention', color: 'hsl(var(--chart-3))' } }
  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <BarChart accessibilityLayer data={rows} margin={{ left: 4, right: 8, top: 8, bottom: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} interval="preserveStartEnd" />
        <YAxis
          tickLine={false}
          axisLine={false}
          width={36}
          fontSize={12}
          domain={[0, 100]}
          tickFormatter={(v: number) => `${v}%`}
        />
        <ChartTooltip
          content={
            <ChartTooltipContent
              formatter={(value, _name, item) => {
                if (value == null) return null
                const row = item?.payload as CohortChartRow | undefined
                return (
                  <span className="flex w-full items-center justify-between gap-3">
                    <span className="text-muted-foreground">Retention</span>
                    <span className="font-mono font-medium tabular-nums">
                      {value}% still active{row ? ` (${row.active.toLocaleString('en-US')} of ${row.total.toLocaleString('en-US')})` : ''}
                    </span>
                  </span>
                )
              }}
            />
          }
        />
        <Bar dataKey="pct" fill="hsl(var(--chart-3))" radius={[3, 3, 0, 0]} />
      </BarChart>
    </ChartContainer>
  )
}
