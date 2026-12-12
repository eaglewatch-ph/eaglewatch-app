'use client'
// components/uir-stats/charts/Pareto.tsx
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
export type { ParetoRow } from './Pareto.impl'
const Lazy = dynamic(() => import('./Pareto.impl').then((m) => m.Pareto), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })
export function Pareto(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 240 }} className="w-full"><Lazy {...props} /></div>
}
