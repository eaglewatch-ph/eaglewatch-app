// app/dashboard/admin/human-resources/experience/ExperienceTrendChart.tsx
'use client'
import { useState } from 'react'
import dynamic from 'next/dynamic'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
import { clipTrendOutliers, dropClippedMonths, monthTick, type ClippedTrend } from '@/lib/experience/trend-clip'
import { EXIT_TRACKING_START_MONTH } from '@/lib/experience/constants'
import { fmtYears } from '@/lib/experience/format'
import { cn } from '@/lib/utils'
// `TAP_LG` — this page's layout switches at `lg` (the chart grid goes
// `grid-cols-1 → lg:grid-cols-2`), matching ExperienceCharts.tsx's own choice
// for the same page. See lib/ui/tap-target.ts.
import { TAP_LG } from '@/lib/ui/tap-target'
import type { TrendPoint } from '@/lib/experience/types'

const Lazy = dynamic(
  () => import('./ExperienceTrendChart.impl').then(m => m.ExperienceTrendChartImpl),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

export function ExperienceTrendChart({
  rows, height = 240, undatedExitCount = 0,
}: {
  rows: TrendPoint[]
  height?: number
  /** Exits withheld from the series because their date is a placeholder — see
   *  lib/experience/load.ts. 0 hides the note entirely. */
  undatedExitCount?: number
}) {
  // The 2026-05 bulk backfill (−5,855 yrs in one month) makes a linear axis
  // useless — clip dominant outlier months to a padded cap, render those bars
  // at reduced opacity, and keep the ACTUAL values in the tooltip + captions.
  // Clipping happens here (outside the lazy boundary) so the captions render
  // below the fixed-height chart box the skeleton reserves.
  const clip = clipTrendOutliers(rows)
  // "Hide outlier months" view — drops clipped months entirely so the axis
  // rescales to organic churn. Local state, not a URL param: the data is
  // already loaded and it's a view preference, not a shareable filter.
  const [hideOutliers, setHideOutliers] = useState(false)
  const hiding = hideOutliers && clip.clipped.length > 0
  const shownRows = hiding ? dropClippedMonths(rows, clip) : rows
  const shownClip: ClippedTrend = hiding ? { rows: shownRows, clipped: [], cap: null } : clip
  const showsUndated = undatedExitCount > 0
  return (
    <div>
      {clip.clipped.length > 0 && (
        <div className="mb-1 flex justify-end">
          <button
            type="button"
            aria-pressed={hideOutliers}
            onClick={() => setHideOutliers(v => !v)}
            className={cn(
              'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition',
              hideOutliers
                ? 'border-gray-900 bg-gray-900 text-white'
                : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50',
              TAP_LG,
            )}
          >
            Hide outlier months
          </button>
        </div>
      )}
      <div style={{ height }} className="w-full">
        <Lazy rows={shownRows} clip={shownClip} height={height} />
      </div>
      {(clip.clipped.length > 0 || showsUndated) && (
        <div className="mt-1.5 space-y-0.5">
          {hiding ? (
            <p className="text-[11px] leading-snug text-gray-500">
              {clip.clipped.length} outlier month{clip.clipped.length === 1 ? '' : 's'} hidden —{' '}
              {clip.clipped.map(c =>
                `${monthTick(c.month)} ${c.field === 'lost' ? 'lost' : 'gained'} ${c.field === 'lost' ? '−' : '+'}${fmtYears(Math.abs(c.actual))} yrs`,
              ).join(' · ')}.
            </p>
          ) : (
            clip.clipped.map(c => {
              // The net line is clamped for clipped months too — say so with the
              // actual net, since the fade only marks the bar.
              const netActual = rows.find(r => r.month === c.month)?.net
              const netNote = clip.cap != null && netActual != null && Math.abs(netActual) > clip.cap
                ? ` (net that month: ${netActual >= 0 ? '+' : '−'}${fmtYears(Math.abs(netActual))} yrs)`
                : ''
              return (
                <p key={`${c.month}:${c.field}`} className="text-[11px] leading-snug text-gray-500">
                  {monthTick(c.month)} {c.field === 'lost' ? 'lost' : 'gained'} is off-scale at{' '}
                  {c.field === 'lost' ? '−' : '+'}{fmtYears(Math.abs(c.actual))} yrs{netNote} — bar clipped
                  (faded) so other months stay readable; hover for exact values.
                </p>
              )
            })
          )}
          {showsUndated && (
            <p className="text-[11px] leading-snug text-gray-500">
              Exit history was encoded {monthTick(EXIT_TRACKING_START_MONTH)}.{' '}
              {undatedExitCount.toLocaleString()} of those exits have no recoverable date and are
              excluded here — their hires still count, so the net line reads slightly optimistic.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
