'use client'
// components/admin/manhour/CrosscheckTrendChart.tsx — PR7 lazy boundary.
// recharts now lives in ./CrosscheckTrendChart.impl and loads as a separate
// async chunk. next/dynamic infers the impl's props, so consumers' imports
// (CrosscheckTrendView, ManhourMiniTrend) are unchanged.
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export const CrosscheckTrendChart = dynamic(
  () => import('./CrosscheckTrendChart.impl').then((m) => m.CrosscheckTrendChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-72 w-full" /> },
)
