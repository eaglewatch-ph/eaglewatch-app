// app/dashboard/admin/human-resources/experience/CohortRetentionChart.tsx
'use client'
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

const Lazy = dynamic(
  () => import('./CohortRetentionChart.impl').then(m => m.CohortRetentionChart),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function CohortRetentionChart(props: ComponentProps<typeof Lazy>) {
  return <div style={{ height: props.height ?? 240 }} className="w-full"><Lazy {...props} /></div>
}
