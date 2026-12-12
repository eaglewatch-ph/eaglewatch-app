'use client'
// components/admin/deployment-stats/StatEraLineChart.tsx — lazy boundary,
// same split as HealthBarChart.tsx: recharts stays out of the initial bundle,
// and the wrapper reserves height so the skeleton→chart swap shifts no layout.
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { EraLineSeries } from './StatEraLineChart.impl'

const LazyStatEraLineChart = dynamic(
  () => import('./StatEraLineChart.impl').then((m) => m.StatEraLineChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function StatEraLineChart(props: ComponentProps<typeof LazyStatEraLineChart>) {
  return (
    <div style={{ height: props.height ?? 288 }} className="w-full">
      <LazyStatEraLineChart {...props} />
    </div>
  )
}
