'use client'
// components/admin/movements/DeploymentTrendChart.tsx — lazy boundary,
// same pattern as DeploymentReportChart.tsx.
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { DeploymentTrendDatum } from './DeploymentTrendChart.impl'

export const DeploymentTrendChart = dynamic(
  () => import('./DeploymentTrendChart.impl').then((m) => m.DeploymentTrendChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-48 w-full" /> },
)
