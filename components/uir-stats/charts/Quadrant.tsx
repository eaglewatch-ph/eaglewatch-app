'use client'
// components/uir-stats/charts/Quadrant.tsx
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
const Lazy = dynamic(() => import('./Quadrant.impl').then((m) => m.Quadrant), { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> })
export function Quadrant(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 280 }} className="w-full"><Lazy {...props} /></div>
}
