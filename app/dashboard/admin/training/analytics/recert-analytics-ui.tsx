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
import { rateBand, type RateBand } from './recert-analytics-config'
import { HealthLineChart } from '@/components/dashboard/charts/HealthLineChart'
import { HealthBarChart } from '@/components/dashboard/charts/HealthBarChart'
import type { TrendPoint, ThroughputBarRow } from '@/lib/training/recert-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const BAND_FILL: Record<RateBand, string> = { ok: '#10b981', soon: '#f59e0b', over: '#dc2626' }

function pct1(n: number, total: number): number {
  return total === 0 ? 0 : Math.round((n / total) * 1000) / 10
}

/** 100% horizontal stacked composition bar — the accessible alternative to a donut
 *  (donut = a11y grade C, color-only slices). role="img" + aria summary; counts + %
 *  shown as text in the legend. */
export function WorkforceCompositionBar({ kpis, audience = 'guards' }: { kpis: RecertAnalytics['kpis']; audience?: TrainingAudience }) {
  const total = kpis.totalGuards
  const segs = [
    { label: 'Compliant', n: kpis.compliant, color: '#10b981' },
    { label: 'Due soon', n: kpis.dueSoon, color: '#f59e0b' },
    { label: 'Overdue', n: kpis.overdue, color: '#dc2626' },
  ]
  const aria = segs.map((s) => `${pct1(s.n, total)}% ${s.label.toLowerCase()}`).join(', ')
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="mb-1 flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Workforce by recert state</h3>
          <p className="text-[11.5px] text-slate-400">Distinct {audience === 'office' ? 'office staff' : 'guards'} · {total} with a recurring cert</p>
        </div>
        <span className="text-[10.5px] font-semibold text-slate-400">SLA target ≥ 90%</span>
      </div>
      {total === 0 ? (
        <p className="py-6 text-center text-sm text-slate-400">No recurring certifications yet.</p>
      ) : (
        <>
          <div className="mt-1.5 flex h-8 overflow-hidden rounded-lg border border-slate-200" role="img" aria-label={aria}>
            {segs.map((s) => {
              if (s.n === 0) return null
              const w = pct1(s.n, total)
              return (
                <div
                  key={s.label}
                  className="flex items-center justify-center text-xs font-bold tabular-nums text-white"
                  style={{ width: `${w}%`, background: s.color }}
                >
                  {w >= 8 ? `${w}%` : ''}
                </div>
              )
            })}
          </div>
          <div className="mt-2.5 flex flex-wrap gap-3.5 text-xs text-slate-500">
            {segs.map((s) => (
              <span key={s.label} className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} aria-hidden />
                {s.label} · <b className="text-slate-900 tabular-nums">{s.n}</b>
              </span>
            ))}
          </div>
          <p className="mt-2.5 text-[11px] text-slate-400">Counts + % stay visible as text — readable without distinguishing hues.</p>
        </>
      )}
    </div>
  )
}

/** Overdue aging — segmented bar of distinct overdue guards by days past due. Each
 *  band links to the Refreshers lens (band-window scoping is the 7c §F follow-up). */
export function OverdueAgingBar({ aging, overdue, audience = 'guards' }: { aging: AgingBuckets; overdue: number; audience?: TrainingAudience }) {
  const bands = [
    { label: '0–30 days', n: aging.d0_30, color: '#f59e0b' },
    { label: '31–60', n: aging.d31_60, color: '#ea580c' },
    { label: '61–90', n: aging.d61_90, color: '#dc2626' },
    { label: '90+', n: aging.d90_plus, color: '#7f1d1d' },
  ]
  const href = `/dashboard/admin/training/refreshers${audience === 'office' ? '?audience=office' : ''}`
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="text-sm font-semibold">Overdue aging</h3>
      <p className="mb-2 text-[11.5px] text-slate-400">Distinct overdue {audience === 'office' ? 'office staff' : 'guards'} by days past due — click a band to open the lens</p>
      {overdue === 0 ? (
        <p className="py-6 text-center text-sm text-slate-400">No overdue {audience === 'office' ? 'office staff' : 'guards'}.</p>
      ) : (
        <>
          <div className="mt-1.5 flex h-12 overflow-hidden rounded-lg border border-slate-200">
            {bands.map((b) =>
              b.n === 0 ? null : (
                <Link
                  key={b.label}
                  href={href}
                  className={cn('flex flex-col items-center justify-center text-white transition-opacity hover:opacity-90', TAP_MD)}
                  style={{ width: `${pct1(b.n, overdue)}%`, background: b.color }}
                >
                  <span className="text-[15px] font-bold tabular-nums">{b.n}</span>
                  <span className="text-[10px] font-semibold uppercase tracking-wide opacity-90">{b.label}</span>
                </Link>
              ),
            )}
          </div>
          <p className="mt-2.5 text-[11px] text-slate-400">The 90+ band is the priority queue for retro-enforcement hard-lock candidates.</p>
        </>
      )}
    </div>
  )
}

/** Full-width callout: how many overdue certs are driven by a client/site cadence
 *  override (Phase 8), linking the cadence editor. Shown only when at least one
 *  overdue cert is override-driven (the callout is specifically about overrides). */
export function CadenceSourceCallout({ overrideOverdue, totalOverdueRows }: { overrideOverdue: number; totalOverdueRows: number }) {
  if (totalOverdueRows === 0 || overrideOverdue === 0) return null
  return (
    <div className="mt-3.5 flex items-center gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-indigo-200 bg-white text-indigo-600" aria-hidden>
        <RotateCw className="h-4 w-4" />
      </span>
      <p className="text-[13px] text-slate-600">
        <b className="text-slate-900">{overrideOverdue} of {totalOverdueRows}</b> overdue certs are driven by a{' '}
        <b className="text-slate-900">client / site cadence override</b> (Phase 8), not the module default.
      </p>
      <Link href="/dashboard/admin/training" className={cn('ml-auto whitespace-nowrap text-[12.5px] font-bold text-indigo-700 hover:underline', TAP_MD, 'inline-flex items-center md:inline')}>
        Manage cadences →
      </Link>
    </div>
  )
}

/** Bullet rate cell (AAA): threshold-banded fill + a fixed 90% SLA target marker +
 *  the exact % as tabular text — never hover-only. */
export function RateBulletCell({ rate }: { rate: number }) {
  const band = rateBand(rate)
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="relative h-2 w-24 overflow-hidden rounded-full bg-slate-100">
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, rate)}%`, background: BAND_FILL[band] }} />
        {/* 90% SLA target marker */}
        <span className="absolute inset-y-0 w-0.5 bg-slate-900/40" style={{ left: '90%' }} aria-hidden />
      </span>
      <span className="w-12 text-right font-bold tabular-nums">{rate.toFixed(1)}%</span>
    </div>
  )
}

/** Compliance rate over time (snapshot-forward). Single series + a scope selector
 *  rendered by the parent. connectNulls=false → honest gaps for sparse history.
 *  "History begins at launch" because past rate is unreconstructable (spec §B1). */
export function ComplianceTrendCard({
  points,
  scopeControl,
  launchNote,
}: {
  points: TrendPoint[]
  scopeControl: ReactNode
  launchNote: string
}) {
  // Date-only label anchored to noon-UTC → same calendar day in either zone (lint:tz-safe).
  const rows = points.map((p) => ({
    label: new Date(p.day + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' }),
    rate: p.rate,
  }))
  const latest = points.length ? points[points.length - 1].rate : null
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="mb-1 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Compliance rate over time</h3>
          <p className="text-[11.5px] text-slate-400">
            {latest == null ? 'No snapshots yet' : `Latest ${latest.toFixed(1)}%`} · {launchNote}
          </p>
        </div>
        {scopeControl}
      </div>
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
      <p className="mt-2 text-[11px] text-slate-400">
        Rate is snapshotted forward daily — it cannot be reconstructed for dates before launch.
      </p>
    </div>
  )
}

/** Recert activity per month (event-derived, retroactive). Stacked bars by source.
 *  Works day 1 over existing completed_at timestamps (spec §B2). */
export function ThroughputCard({ rows, allAudiences = false }: { rows: ThroughputBarRow[]; allAudiences?: boolean }) {
  const total = rows.reduce((s, r) => s + r.initial + r.retake + r.recert, 0)
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="text-sm font-semibold">Recert activity per month</h3>
      <p className="mb-1 text-[11.5px] text-slate-400">{allAudiences ? 'All audiences · ' : ''}Completed module cycles by type · {total} in range</p>
      <div role="img" aria-label={`Monthly recert activity across ${rows.length} month(s), ${total} completions total`}>
        <HealthBarChart
          rows={rows as unknown as Record<string, string | number>[]}
          xKey="label"
          height={220}
          stacked
          series={[
            { dataKey: 'initial', label: 'Initial', color: 'hsl(var(--chart-1))' },
            { dataKey: 'retake', label: 'Retake', color: 'hsl(var(--chart-2))' },
            { dataKey: 'recert', label: 'Recert', color: 'hsl(var(--chart-3))' },
          ]}
        />
      </div>
      <p className="mt-2 text-[11px] text-slate-400">Initial = first pass · Retake = exam re-sit · Recert = recurring refresher.</p>
    </div>
  )
}
