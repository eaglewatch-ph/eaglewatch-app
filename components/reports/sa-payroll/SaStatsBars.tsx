'use client'
// components/reports/sa-payroll/SaStatsBars.tsx
// Lazy wrapper (repo chart pattern): recharts loads as its own async
// chunk; ChartSkeleton reserves the height so nothing shifts.

import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

export type { SaBarSeries, SaBarRow } from './SaStatsBars.impl'

const LazySaStatsBars = dynamic(
  () => import('./SaStatsBars.impl').then((m) => m.SaStatsBars),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function SaStatsBars(props: ComponentProps<typeof LazySaStatsBars>) {
  return (
    <div style={{ height: props.height }} className="w-full">
      <LazySaStatsBars {...props} />
    </div>
  )
}
