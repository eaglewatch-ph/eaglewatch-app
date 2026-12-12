'use client'
// components/admin/movements/DeploymentReportChart.impl.tsx — recharts bar
// chart extracted from DeploymentReportView (PR7). Loaded via the dynamic
// wrapper so recharts stays out of the deployment-report route's initial JS.
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'

const CHART_CONFIG: ChartConfig = { total: { label: 'Deployments', color: 'hsl(var(--chart-1))' } }

export type DeploymentReportChartDatum = { origin: string; total: number; key: string }

export function DeploymentReportChart({ data, onBarClick }: {
  data: DeploymentReportChartDatum[]
  onBarClick?: (key: string) => void
}) {
  return (
    <ChartContainer config={CHART_CONFIG} className="h-64 w-full">
      <BarChart data={data} margin={{ left: 4, right: 8, top: 8 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="origin" tickLine={false} axisLine={false} tickMargin={8} fontSize={11} />
        <YAxis tickLine={false} axisLine={false} width={32} fontSize={11} allowDecimals={false} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <Bar
          dataKey="total"
          fill="var(--color-total)"
          radius={4}
          className={onBarClick ? 'cursor-pointer' : undefined}
          onClick={(d: { payload?: DeploymentReportChartDatum }) => {
            const key = d?.payload?.key
            if (key && onBarClick) onBarClick(key)
          }}
        />
      </BarChart>
    </ChartContainer>
  )
}
