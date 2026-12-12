'use client'
// components/uir-stats/charts/TreemapChart.tsx
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
const Lazy = dynamic(() => import('./TreemapChart.impl').then((m) => m.TreemapChart), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })
export function TreemapChart(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 280 }} className="w-full"><Lazy {...props} /></div>
}
