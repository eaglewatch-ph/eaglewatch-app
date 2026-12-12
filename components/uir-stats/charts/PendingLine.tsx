'use client'
// components/uir-stats/charts/PendingLine.tsx — lazy boundary (same shape as DailyTrend.tsx).
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { PendingPoint } from './PendingLine.impl'

const Lazy = dynamic(() => import('./PendingLine.impl').then((m) => m.PendingLine), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })

export function PendingLine(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 240 }} className="w-full"><Lazy {...props} /></div>
}
