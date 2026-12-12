'use client'
// components/dashboard/charts/HealthDonutChart.tsx — PR7 lazy boundary.
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export const HealthDonutChart = dynamic(
  () => import('./HealthDonutChart.impl').then((m) => m.HealthDonutChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-48 w-full" /> },
)
