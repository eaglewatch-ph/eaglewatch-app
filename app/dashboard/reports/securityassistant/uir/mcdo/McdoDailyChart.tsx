'use client'
// Lazy boundary for the daily-sent chart (same shape as components/uir-stats/charts/DailyTrend.tsx).
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { McdoDailyRow } from './McdoDailyChart.impl'

const Lazy = dynamic(() => import('./McdoDailyChart.impl').then((m) => m.McdoDailyChart), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })

export function McdoDailyChart(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 240 }} className="w-full"><Lazy {...props} /></div>
}
