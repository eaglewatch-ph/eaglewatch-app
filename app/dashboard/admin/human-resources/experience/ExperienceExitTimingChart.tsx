// app/dashboard/admin/human-resources/experience/ExperienceExitTimingChart.tsx
'use client'
import type { ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'

const Lazy = dynamic(
  () => import('./ExperienceExitTimingChart.impl').then(m => m.ExperienceExitTimingChart),
  // `flex-1` rather than `h-full`: the box below sizes itself with min-height,
  // so its own height stays `auto` and a percentage height on the child would
  // resolve against nothing and collapse.
  { ssr: false, loading: () => <ChartSkeleton className="w-full flex-1" /> },
)

export function ExperienceExitTimingChart(props: ComponentProps<typeof Lazy>) {
  // MIN-height, not height. The impl renders the chart AND its "N exits have
  // no recorded stint start / N back-outs" footnote inside this box, so a
  // fixed height makes the footnote overflow and draw on top of whatever
  // follows — visible the moment a panel puts a second caption under the
  // chart. The value still has to be here (not dropped) because it reserves
  // the chart's space while the lazy impl loads.
  return (
    <div style={{ minHeight: props.height ?? 240 }} className="flex w-full flex-col">
      <Lazy {...props} />
    </div>
  )
}
