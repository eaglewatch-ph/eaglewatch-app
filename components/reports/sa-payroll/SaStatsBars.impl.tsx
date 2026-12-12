'use client'
// components/reports/sa-payroll/SaStatsBars.impl.tsx
// Horizontal bar chart for the SA payroll stats dashboard (worked-vs-idle
// stacked per SA; OT leaders). recharts is client-only — loaded lazily via
// SaStatsBars.tsx. Values are MINUTES; ticks/tooltips/labels format via
// formatMins so "740" reads "12h 20m". Direct value labels are the relief
// channel for low-contrast fills (dataviz rule).

import { BarChart, Bar, XAxis, YAxis, CartesianGrid, LabelList } from 'recharts'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
} from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import { formatMins } from '@/lib/sa-payroll/format'

export type SaBarSeries = { dataKey: string; label: string; color: string }
export type SaBarRow = Record<string, string | number>

type Props = {
  rows: SaBarRow[]
  /** Category key (SA name) shown on the Y axis */
  yKey: string
  series: SaBarSeries[]
  stacked?: boolean
  /** Row key rendered as a right-side direct label (e.g. total mins) */
  labelKey?: string
  height: number
}

export function SaStatsBars({ rows, yKey, series, stacked = false, labelKey, height }: Props) {
  if (rows.length === 0) {
    return (
      <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>
        No data for this period
      </div>
    )
  }
  const config: ChartConfig = Object.fromEntries(
    series.map((s) => [s.dataKey, { label: s.label, color: s.color }]),
  )
  const stackId = stacked ? 'stack' : undefined
  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <BarChart data={rows} layout="vertical" margin={{ left: 8, right: 56, top: 4, bottom: 4 }}>
        <CartesianGrid horizontal={false} />
        <XAxis
          type="number"
          tickLine={false}
          axisLine={false}
          fontSize={11}
          tickFormatter={(v: number) => formatMins(v)}
        />
        <YAxis dataKey={yKey} type="category" tickLine={false} axisLine={false} width={132} fontSize={11} />
        <ChartTooltip
          content={
            <ChartTooltipContent
              formatter={(value, name, item) => (
                <span className="flex w-full items-center justify-between gap-3">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: item?.color as string }} />
                    {config[name as string]?.label ?? name}
                  </span>
                  <span className="font-mono font-medium tabular-nums">{formatMins(Number(value))}</span>
                </span>
              )}
            />
          }
        />
        {series.length > 1 && <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />}
        {series.map((s, i) => (
          <Bar key={s.dataKey} dataKey={s.dataKey} stackId={stackId} fill={s.color} radius={i === series.length - 1 ? [0, 3, 3, 0] : [0, 0, 0, 0]}>
            {labelKey && i === series.length - 1 && (
              <LabelList
                dataKey={labelKey}
                position="right"
                fontSize={10}
                fill="#52514e"
                formatter={(v: unknown) => formatMins(Number(v))}
              />
            )}
          </Bar>
        ))}
      </BarChart>
    </ChartContainer>
  )
}
