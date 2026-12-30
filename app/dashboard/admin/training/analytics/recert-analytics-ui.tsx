// app/dashboard/admin/training/analytics/recert-analytics-ui.tsx
// Server-safe presentational pieces for the Analytics tab. No 'use client' — these
// render no interactivity; the importing client component bundles them. Pure CSS,
// AA-accessible: counts + % stay visible as text (no color-only encoding), every
// segment carries a word, numbers use tabular-nums. (recharts trends = PR7b.)
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import type { ReactNode } from 'react'
import Link from 'next/link'
import { RotateCw } from 'lucide-react'
import type { RecertAnalytics, AgingBuckets } from '@/lib/training/recert-analytics'
import { rateBand, refreshersHref, type RateBand, type ScopeFilters } from './recert-analytics-config'
import { RECERT_SLA_TARGET } from '@/lib/training/recert'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { HealthLineChart } from '@/components/dashboard/charts/HealthLineChart'
import { HealthBarChart } from '@/components/dashboard/charts/HealthBarChart'
import type { TrendPoint, ThroughputBarRow } from '@/lib/training/recert-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const BAND_FILL: Record<RateBand, string> = { ok: 'bg-success-solid', soon: 'bg-warning-icon', over: 'bg-danger-fg' }

function pct1(n: number, total: number): number {
  return total === 0 ? 0 : Math.round((n / total) * 1000) / 10
}

const swatch = (fill: string) => <span className={cn('size-3 shrink-0 rounded-sm', fill)} aria-hidden="true" />
const note = 'text-xs text-muted-foreground'
const empty = 'py-6 text-center text-sm text-muted-foreground'

/** 100% horizontal stacked composition bar — the accessible alternative to a donut
 *  (donut = a11y grade C, color-only slices). role="img" + aria summary; counts + %
 *  shown as text in the legend. */
export function WorkforceCompositionBar({ kpis, audience = 'guards' }: { kpis: RecertAnalytics['kpis']; audience?: TrainingAudience }) {
  const total = kpis.totalGuards
  const segs = [
    { label: 'Compliant', n: kpis.compliant, fill: 'bg-success-solid' },
    { label: 'Due soon', n: kpis.dueSoon, fill: 'bg-warning-icon' },
    { label: 'Overdue', n: kpis.overdue, fill: 'bg-danger-fg' },
  ]
  const aria = segs.map((s) => `${pct1(s.n, total)}% ${s.label.toLowerCase()}`).join(', ')
  return (
    <Panel title="Workforce by state" actions={<span className={note}>Target {RECERT_SLA_TARGET}%</span>}>
      <p className={note}>{total} {audience === 'office' ? 'office staff' : 'guards'} with a repeating certification</p>
      {total === 0 ? (
        <p className={empty}>No repeating certifications yet.</p>
      ) : (
        <>
          <div className="mt-2 flex h-6 overflow-hidden rounded-lg bg-muted" role="img" aria-label={aria}>
            {segs.map((s) => (s.n === 0 ? null : <div key={s.label} className={s.fill} style={{ width: `${pct1(s.n, total)}%` }} />))}
          </div>
          <div className="mt-3 flex flex-wrap gap-4 text-sm">
            {segs.map((s) => (
              <span key={s.label} className="inline-flex items-center gap-2">
                {swatch(s.fill)}
                {s.label} · <b className="tabular-nums">{s.n}</b> <span className="text-muted-foreground tabular-nums">({pct1(s.n, total)}%)</span>
              </span>
            ))}
          </div>
        </>
      )}
    </Panel>
  )
}

/** Overdue aging — distinct overdue people by days past due: the bar is a picture, and each band under it opens the Refreshers list filtered to it. */
export function OverdueAgingBar({ aging, overdue, audience = 'guards', filters }: { aging: AgingBuckets; overdue: number; audience?: TrainingAudience; filters?: ScopeFilters }) {
  const people = audience === 'office' ? 'office staff' : 'guards'
  const bands = [
    { age: '0_30', label: '0–30 days', n: aging.d0_30, fill: 'bg-warning-icon' },
    { age: '31_60', label: '31–60 days', n: aging.d31_60, fill: 'bg-warning-fg' },
    { age: '61_90', label: '61–90 days', n: aging.d61_90, fill: 'bg-danger-fg' },
    { age: '90_plus', label: '90+ days', n: aging.d90_plus, fill: 'bg-foreground' },
  ]
  return (
    <Panel title="How long overdue">
      <p className={note}>Overdue {people} by days past due. Pick a band to see them.</p>
      {overdue === 0 ? (
        <p className={empty}>No overdue {people}.</p>
      ) : (
        <>
          <div className="mt-2 flex h-6 overflow-hidden rounded-lg bg-muted" role="img" aria-label={bands.map((b) => `${b.n} at ${b.label}`).join(', ')}>
            {bands.map((b) => (b.n === 0 ? null : <div key={b.age} className={b.fill} style={{ width: `${pct1(b.n, overdue)}%` }} />))}
          </div>
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
            {bands.map((b) => (
              <Link key={b.age} href={refreshersHref({ age: b.age }, audience, filters)} className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-link hover:underline')}>
                {swatch(b.fill)}
                {b.label} · <b className="tabular-nums">{b.n}</b>
              </Link>
            ))}
          </div>
        </>
      )}
    </Panel>
  )
}

/** Full-width callout: how many overdue certifications follow a client or site schedule, linking the schedule editor. Shown only when at least one does. */
export function CadenceSourceCallout({ overrideOverdue, totalOverdueRows }: { overrideOverdue: number; totalOverdueRows: number }) {
  if (totalOverdueRows === 0 || overrideOverdue === 0) return null
  return (
    <Panel as="div" className="flex flex-wrap items-center gap-3">
      <RotateCw className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <p className="min-w-0 flex-1 break-words text-sm">
        <b>{overrideOverdue} of {totalOverdueRows}</b> overdue certifications follow a client or site schedule, not the module&apos;s own.
      </p>
      <Link href="/dashboard/admin/training" className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link hover:underline md:inline')}>
        Manage schedules
      </Link>
    </Panel>
  )
}

/** Bullet rate cell (AAA): threshold-banded fill + a fixed target marker +
 *  the exact % as tabular text — never hover-only. */
export function RateBulletCell({ rate }: { rate: number }) {
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="relative h-2 w-24 overflow-hidden rounded-full bg-muted">
        <span className={cn('absolute inset-y-0 left-0 rounded-full', BAND_FILL[rateBand(rate)])} style={{ width: `${Math.min(100, rate)}%` }} />
        <span className="absolute inset-y-0 w-0.5 bg-foreground/40" style={{ left: `${RECERT_SLA_TARGET}%` }} aria-hidden="true" />
      </span>
      <span className="w-12 text-right font-bold tabular-nums">{rate.toFixed(1)}%</span>
    </div>
  )
}

/** Compliance rate over time (snapshot-forward). Single series + a scope selector
 *  rendered by the parent. connectNulls=false → honest gaps for sparse history.
 *  "History begins at launch" because past rate is unreconstructable (spec §B1).
 *  `points` null = the read did not load. */
export function ComplianceTrendCard({
  points,
  scopeControl,
  launchNote,
}: {
  points: TrendPoint[] | null
  scopeControl: ReactNode
  launchNote: string
}) {
  // Date-only label anchored to noon-UTC → same calendar day in either zone (lint:tz-safe).
  const rows = (points ?? []).map((p) => ({
    label: new Date(p.day + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' }),
    rate: p.rate,
  }))
  const latest = points?.length ? points[points.length - 1].rate : null
  return (
    <Panel title="Compliance rate over time" actions={scopeControl}>
      {!points ? (
        <LoadFailedAlert what="the compliance history" />
      ) : (
        <>
          <p className={cn(note, 'mb-2')}>{latest == null ? 'No snapshots yet' : `Latest ${latest.toFixed(1)}%`} · {launchNote}</p>
          <div
            role="img"
            aria-label={
              points.length
                ? `Compliance rate trend across ${points.length} day(s), latest ${latest?.toFixed(1)}%`
                : 'Compliance rate trend — no snapshots recorded yet'
            }
          >
            <HealthLineChart
              rows={rows}
              xKey="label"
              height={200}
              connectNulls={false}
              series={[{ dataKey: 'rate', label: 'Compliance rate %', color: 'hsl(var(--chart-1))' }]}
            />
          </div>
          <p className={cn(note, 'mt-2')}>The rate is recorded once a day, so there is none for days before recording began.</p>
        </>
      )}
    </Panel>
  )
}

/** Completed training per month (event-derived, retroactive), stacked by source. Always every audience and every client: the read takes neither.
 *  `rows` null = the read did not load. */
export function ThroughputCard({ rows }: { rows: ThroughputBarRow[] | null }) {
  const total = (rows ?? []).reduce((s, r) => s + r.initial + r.retake + r.recert, 0)
  return (
    <Panel title="Completed training per month">
      {!rows ? (
        <LoadFailedAlert what="the monthly activity" />
      ) : (
        <>
          <p className={cn(note, 'mb-2')}>Everyone, all clients · {total} in the last 12 months</p>
          <div role="img" aria-label={`Completed training across ${rows.length} month(s), ${total} completions total`}>
            <HealthBarChart
              rows={rows as unknown as Record<string, string | number>[]}
              xKey="label"
              height={220}
              stacked
              series={[
                { dataKey: 'initial', label: 'First time', color: 'hsl(var(--chart-1))' },
                { dataKey: 'retake', label: 'Exam retake', color: 'hsl(var(--chart-2))' },
                { dataKey: 'recert', label: 'Refresher', color: 'hsl(var(--chart-3))' },
              ]}
            />
          </div>
        </>
      )}
    </Panel>
  )
}
