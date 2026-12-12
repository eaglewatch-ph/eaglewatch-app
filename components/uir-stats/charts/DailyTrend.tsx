'use client'
// components/uir-stats/charts/DailyTrend.tsx — lazy boundary (same shape as HealthBarChart.tsx).
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { DailyTrendRow, DailyMarker } from './DailyTrend.impl'

const Lazy = dynamic(() => import('./DailyTrend.impl').then((m) => m.DailyTrend), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })

export function DailyTrend(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 240 }} className="w-full"><Lazy {...props} /></div>
}
