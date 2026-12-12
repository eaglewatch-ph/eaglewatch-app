'use client'
// components/dashboard/charts/HealthLineChart.tsx — PR7 lazy boundary.
// recharts impl moved to ./HealthLineChart.impl; types re-exported so
// consumer imports (component + HealthLineChartRow + LineSeries) are unchanged.
// The wrapper reserves the chart's height so the skeleton→chart swap is
// prop-aware and shifts no layout.
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { HealthLineChartRow, LineSeries } from './HealthLineChart.impl'

const LazyHealthLineChart = dynamic(
  () => import('./HealthLineChart.impl').then((m) => m.HealthLineChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function HealthLineChart(props: ComponentProps<typeof LazyHealthLineChart>) {
  return (
    <div style={{ height: props.height ?? 150 }} className="w-full">
      <LazyHealthLineChart {...props} />
    </div>
  )
}
