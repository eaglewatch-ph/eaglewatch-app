'use client'
// components/admin/movements/DeploymentReportChart.tsx — PR7 lazy boundary.
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { DeploymentReportChartDatum } from './DeploymentReportChart.impl'

export const DeploymentReportChart = dynamic(
  () => import('./DeploymentReportChart.impl').then((m) => m.DeploymentReportChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-64 w-full" /> },
)
