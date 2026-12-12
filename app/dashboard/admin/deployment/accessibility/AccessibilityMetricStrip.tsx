// app/dashboard/admin/deployment/accessibility/AccessibilityMetricStrip.tsx
//
// Server component (no 'use client' — plain data in, no interactivity) that
// renders the 7-tile metric strip + compliance sparkline under the page tabs
// (Overdue, Submissions and Travel tabs only; page.tsx decides).
// A count whose read failed is `null` and says "Couldn't load" — never 0.

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { AccessibilityMetrics } from '@/lib/accessibility/loader'
import type { CyclePoint } from '@/lib/accessibility/compliance'

export type Tone = 'neutral' | 'danger' | 'success' | 'warning'
type Tile = { label: string; value: string | number | null; tone: Tone; hint?: string }

const TILE_TONES: Record<Tone, string> = {
  neutral: 'bg-card',
  danger: 'bg-danger-bg border-danger-fg/30',
  success: 'bg-success-bg border-success-fg/30',
  warning: 'bg-warning-surface border-warning-border',
}

/** The compliance tile reads red below this share of guards confirmed on time (the hint on the tile says so). */
export const COMPLIANCE_TARGET = 80

export default function AccessibilityMetricStrip({
  metrics, rate, trend, noAccountTotal,
}: {
  metrics: AccessibilityMetrics
  /** Active roster guards with no working login (org-wide, ignores every filter). */
  noAccountTotal: number
  rate: number
  trend: CyclePoint[]
}) {
  const tiles: Tile[] = [
    { label: 'Overdue now', value: metrics.overdueCount, tone: metrics.overdueCount > 0 ? 'danger' : 'success' },
    { label: 'Submitted today', value: metrics.submittedToday, tone: 'neutral' },
    { label: 'Submitted this cycle', value: metrics.submittedCycle, tone: 'neutral', hint: 'last 15 days' },
    { label: 'Updated their details', value: metrics.cycleWithChanges, tone: 'warning', hint: 'this cycle' },
    { label: 'Confirmed nothing changed', value: metrics.cycleNoChanges, tone: 'neutral', hint: 'this cycle' },
    { label: 'No login yet', value: noAccountTotal, tone: noAccountTotal > 0 ? 'danger' : 'success', hint: 'Active guards with no working login' },
    { label: 'On time', value: `${rate}%`, tone: rate >= COMPLIANCE_TARGET ? 'success' : 'danger', hint: `Guards who confirmed in the last 15 days. Target: ${COMPLIANCE_TARGET} percent` },
  ]

  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-7">
      {tiles.map((t) => (
        <MetricTile key={t.label} label={t.label} value={t.value} tone={t.tone} hint={t.hint}>
          {t.label === 'On time' && <ComplianceSparkline trend={trend} />}
        </MetricTile>
      ))}
    </div>
  )
}

/** One number tile: used by this strip, the Travel stats and the Address fix counts, so they all look alike. `value` null = the read failed (says so, never 0). */
export function MetricTile({ label, value, tone = 'neutral', hint, aside, children }: {
  label: string; value: string | number | null; tone?: Tone; hint?: string
  /** Beside the number (a small trend line). */
  aside?: ReactNode
  /** Under the hint. */
  children?: ReactNode
}) {
  return (
    <div className={cn('rounded-lg border px-4 py-3', TILE_TONES[tone])}>
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="flex items-baseline justify-between gap-2">
        {value === null
          ? <div className="text-base font-semibold text-danger-fg">Couldn&apos;t load</div>
          : <div className="text-2xl font-bold tabular-nums text-foreground">{value}</div>}
        {aside}
      </div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
      {children}
    </div>
  )
}

function ComplianceSparkline({ trend }: { trend: CyclePoint[] }) {
  if (trend.length === 0) return null
  const width = 100
  const height = 24
  const rates = trend.map((p) => p.rate ?? 0)
  const max = Math.max(100, ...rates)
  const min = Math.min(0, ...rates)
  const range = max - min || 1
  const step = trend.length > 1 ? width / (trend.length - 1) : 0
  const points = rates
    .map((r, i) => {
      const x = trend.length > 1 ? i * step : width / 2
      const y = height - ((r - min) / range) * height
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="mt-1.5 h-6 w-full"
      preserveAspectRatio="none"
      role="img"
      aria-label={`On-time trend over the last ${trend.length} cycles`}
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-success-fg"
      />
    </svg>
  )
}
