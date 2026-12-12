'use client'
// components/dashboard/charts/HealthBarChart.tsx — PR7 lazy boundary.
// recharts impl moved to ./HealthBarChart.impl; types re-exported so
// consumer imports (component + BarSeries + HealthBarChartRow) are unchanged.
// The wrapper reserves the chart's height so the skeleton→chart swap is
// prop-aware and shifts no layout (e.g. MonthlyCasesChart passes height=220).
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
import { useIsMobile } from '@/lib/use-is-mobile'

export type { BarSeries, HealthBarChartRow } from './HealthBarChart.impl'

const LazyHealthBarChart = dynamic(
  () => import('./HealthBarChart.impl').then((m) => m.HealthBarChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function HealthBarChart({
  mobileHeight,
  ...props
}: ComponentProps<typeof LazyHealthBarChart> & {
  /**
   * Height to use below `md` instead of `height`. Opt-in, and it belongs on
   * the WRAPPER because the wrapper is what reserves the box the skeleton
   * fills — resolving it inside the impl would let the rendered chart
   * disagree with its own reservation and shift the layout on swap.
   *
   * The case it exists for: a phone-width chart pays ~56px of its height to
   * the angled x-axis the impl switches on (so no category label is silently
   * dropped), which leaves a 200px chart with a 144px plot area. Callers that
   * care hand back the difference.
   */
  mobileHeight?: number
}) {
  const isMobile = useIsMobile()
  const height = (isMobile && mobileHeight != null ? mobileHeight : props.height) ?? 160
  return (
    <div style={{ height }} className="w-full">
      <LazyHealthBarChart {...props} height={height} />
    </div>
  )
}
