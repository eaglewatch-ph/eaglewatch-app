// app/dashboard/admin/training/analytics/recert-analytics-config.ts
// Pure (JSX-free) config + helpers for the recert Analytics tab. Importable by
// BOTH the client component and the 'use server' export action (no JSX / next/link
// here — presentational components live in recert-analytics-ui.tsx).
import type { MetricCardSpec } from '@/components/admin/queue-page/types'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { RECERT_SLA_TARGET } from '@/lib/training/recert'
import type { RecertAnalytics, CohortStat, CohortDimension } from '@/lib/training/recert-analytics'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import type { KpiDeltas } from '@/lib/training/recert-trend'

export const COHORT_DIMENSIONS: { id: CohortDimension; label: string; colHeader: string }[] = [
  { id: 'position', label: 'By position', colHeader: 'Position' },
  { id: 'client', label: 'By client', colHeader: 'Client' },
  { id: 'detachment', label: 'By detachment', colHeader: 'Detachment' },
  { id: 'curriculum', label: 'By curriculum', colHeader: 'Curriculum' },
  { id: 'module', label: 'By module', colHeader: 'Module' },
]

export function cohortDimensionsFor(audience: TrainingAudience) {
  return COHORT_DIMENSIONS.filter((d) => audience === 'office'
    ? d.id !== 'client' && d.id !== 'detachment'
    : d.id !== 'position')
}

export function cohortRowsFor(a: RecertAnalytics, dim: CohortDimension): CohortStat[] {
  switch (dim) {
    case 'position':
      return a.byPosition
    case 'client':
      return a.byClient
    case 'detachment':
      return a.byDetachment
    case 'curriculum':
      return a.byCurriculum
    case 'module':
      return a.byModule
  }
}

/** Where a cohort row links.
 *  - detachment → the Refreshers lens scoped (it natively supports ?det=)
 *  - client / curriculum → the Analytics view re-scoped (header filter params)
 *  - module → the Refreshers lens (a module-level lens filter is the 7c §F follow-up) */
export function cohortHref(dim: CohortDimension, key: string, audience: TrainingAudience = 'guards'): string {
  const suffix = audience === 'office' ? '&audience=office' : ''
  switch (dim) {
    case 'position':
      return `/dashboard/admin/training/analytics?audience=office&cohort=position&scope=position&scopeId=${encodeURIComponent(key)}`
    case 'detachment':
      return `/dashboard/admin/training/refreshers?det=${key}${suffix}`
    case 'client':
      return `/dashboard/admin/training/analytics?client=${key}${suffix}`
    case 'curriculum':
      return `/dashboard/admin/training/analytics?curriculum=${key}${suffix}`
    case 'module':
      return `/dashboard/admin/training/refreshers${audience === 'office' ? '?audience=office' : ''}`
  }
}

export type RateBand = 'over' | 'soon' | 'ok'

/** Bullet-fill threshold band: ≥ target green; within 10 below → amber; else red. */
export function rateBand(rate: number): RateBand {
  if (rate >= RECERT_SLA_TARGET) return 'ok'
  if (rate >= RECERT_SLA_TARGET - 10) return 'soon'
  return 'over'
}

/** Format a signed delta with a unit (uses a real minus sign, not a hyphen). */
function fmtDelta(n: number, unit: string): string {
  const sign = n > 0 ? '+' : n < 0 ? '−' : '±'
  return `${sign}${Math.abs(n)}${unit}`
}
function dirOf(n: number): 'up' | 'down' | 'flat' {
  return n > 0 ? 'up' : n < 0 ? 'down' : 'flat'
}

/** KPI strip specs (MetricCardSpec pattern, rendered by SLAMetricStrip). When a
 *  `comparison` (vs ~4 weeks ago, from §B1 snapshots) is supplied, the rate +
 *  count cards light up a delta chip. Counts where "down is good" (due-soon,
 *  overdue) pass invert so a rise renders red. */
export function buildAnalyticsMetrics(a: RecertAnalytics, comparison?: KpiDeltas | null, audience: TrainingAudience = 'guards'): MetricCardSpec[] {
  const people = audience === 'office' ? 'office staff' : 'guards'
  const band = rateBand(a.kpis.rate)
  const cap = comparison ? 'vs 4 wks ago' : undefined
  const metrics: MetricCardSpec[] = [
    {
      label: 'Compliance rate',
      value: `${a.kpis.rate.toFixed(1)}%`,
      tone: band === 'ok' ? 'emerald' : band === 'soon' ? 'yellow' : 'red',
      delta: comparison
        ? { text: fmtDelta(comparison.rateDeltaPts, ' pts'), dir: dirOf(comparison.rateDeltaPts), caption: cap }
        : undefined,
    },
    {
      label: `Compliant ${people}`,
      value: a.kpis.compliant,
      tone: 'neutral',
      hint: `of ${a.kpis.totalGuards} with a recurring cert`,
      delta: comparison
        ? { text: fmtDelta(comparison.compliantDelta, ''), dir: dirOf(comparison.compliantDelta), caption: cap }
        : undefined,
    },
    {
      label: 'Due soon',
      value: a.kpis.dueSoon,
      tone: 'yellow',
      hint: 'within 14 days',
      delta: comparison
        ? { text: fmtDelta(comparison.dueSoonDelta, ''), dir: dirOf(comparison.dueSoonDelta), invert: true, caption: cap }
        : undefined,
    },
    {
      label: `Overdue ${people}`,
      value: a.kpis.overdue,
      tone: a.kpis.overdue > 0 ? 'red' : 'neutral',
      hint: 'past the refresher due date',
      delta: comparison
        ? { text: fmtDelta(comparison.overdueDelta, ''), dir: dirOf(comparison.overdueDelta), invert: true, caption: cap }
        : undefined,
    },
    { label: 'Modules tracked', value: a.kpis.modulesTracked, tone: 'neutral', hint: 'recurring certifications' },
  ]
  return metrics
}

/** CSV columns for the active cohort breakdown export. Flat string keys over the
 *  Record<string, unknown> rows returned by exportRecertAnalyticsRows. */
export const ANALYTICS_CSV_COLUMNS: ColumnDef<Record<string, unknown>>[] = [
  { label: 'Cohort', field: 'cohort' },
  { label: 'Guards', field: 'guards' },
  { label: 'Compliant', field: 'compliant' },
  { label: 'Due soon', field: 'dueSoon' },
  { label: 'Overdue', field: 'overdue' },
  { label: 'Compliance rate %', field: 'rate' },
]
