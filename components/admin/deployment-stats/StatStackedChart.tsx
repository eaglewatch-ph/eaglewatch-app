'use client'
// components/admin/deployment-stats/StatStackedChart.tsx — lazy boundary,
// same split as HealthBarChart.tsx.
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

const LazyStatStackedChart = dynamic(
  () => import('./StatStackedChart.impl').then((m) => m.StatStackedChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function StatStackedChart(props: ComponentProps<typeof LazyStatStackedChart>) {
  return (
    <div style={{ height: props.height ?? 288 }} className="w-full">
      <LazyStatStackedChart {...props} />
    </div>
  )
}
