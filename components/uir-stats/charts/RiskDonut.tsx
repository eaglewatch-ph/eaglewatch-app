'use client'
// components/uir-stats/charts/RiskDonut.tsx
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
export type { DonutSlice } from './RiskDonut.impl'
const Lazy = dynamic(() => import('./RiskDonut.impl').then((m) => m.RiskDonut), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })
export function RiskDonut(props: ComponentProps<typeof Lazy>) {
  const size = props.size ?? 160
  return <div style={{ height: size, width: size }} className="mx-auto"><Lazy {...props} /></div>
}
