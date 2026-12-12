'use client'
import { useCallback, useMemo, useTransition } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { Loader2 } from 'lucide-react'
import { RECERT_SLA_TARGET } from '@/lib/training/recert'
import SLAMetricStrip from '@/components/admin/queue-page/SLAMetricStrip'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import type { RecertAnalytics, CohortDimension } from '@/lib/training/recert-analytics'
import {
  cohortDimensionsFor,
  cohortRowsFor,
  cohortHref,
  buildAnalyticsMetrics,
  ANALYTICS_CSV_COLUMNS,
} from './recert-analytics-config'
import {
  WorkforceCompositionBar,
  OverdueAgingBar,
  CadenceSourceCallout,
  RateBulletCell,
  ComplianceTrendCard,
  ThroughputCard,
} from './recert-analytics-ui'
import { exportRecertAnalyticsRows } from './recert-analytics-export-actions'
import type { KpiDeltas, TrendPoint, ThroughputBarRow, SnapshotScope } from '@/lib/training/recert-trend'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE_SIZE = 25

type Props = {
  audience: TrainingAudience
  analytics: RecertAnalytics
  clientOptions: { id: string; name: string }[]
  curriculaOptions: { id: string; name: string }[]
  clientId: string | null
  curriculumId: string | null
  curriculumLabel: string | null
  initialCohort: CohortDimension
  initialPage: number
  kpiDeltas: KpiDeltas | null
  trendPoints: TrendPoint[]
  throughputRows: ThroughputBarRow[]
  lineScope: { scope: SnapshotScope; scopeId: string | null }
  lineScopeLabel: string
  launchNote: string
}

export default function RecertAnalyticsClient(props: Props) {
  const today = useToday() // server-computed PHT day for the export filename
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  const [pending, startTransition] = useTransition()

  // ── URL-backed view state ────────────────────────────────────────────────
  // useSearchParams is the single source of truth for the two client-applied
  // controls (cohort + page), matching the Onboarding / Refreshers lenses:
  // Next keeps the hook in sync with native History writes, so a chip click
  // re-renders in the same frame with no navigation, AND the browser Back
  // button walks the cohort/page history. The previous useState pair looked
  // identical on screen but Back did nothing and a deep link only worked on a
  // cold load.
  const dimensions = cohortDimensionsFor(props.audience)
  const cohort: CohortDimension =
    dimensions.find((d) => d.id === sp.get('cohort'))?.id ?? props.initialCohort
  const page = Math.max(1, parseInt(sp.get('page') ?? '', 10) || props.initialPage)

  const metrics = useMemo(() => buildAnalyticsMetrics(props.analytics, props.kpiDeltas, props.audience), [props.analytics, props.kpiDeltas, props.audience])
  const rows = cohortRowsFor(props.analytics, cohort)
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const clamped = Math.min(Math.max(1, page), totalPages)
  const pageRows = rows.slice((clamped - 1) * PAGE_SIZE, clamped * PAGE_SIZE)
  const col = dimensions.find((d) => d.id === cohort)!

  const { module: mSrc, client: cSrc, detachment: dSrc } = props.analytics.cadenceSourceSplit
  const overrideOverdue = cSrc + dSrc
  const totalOverdueRows = mSrc + cSrc + dSrc

  // Shallow URL writer for the client-applied controls (cohort + page). Reads
  // window.location.search rather than the hook so two writes in one frame
  // can't clobber each other, and — critically — so params this control does
  // not own are CARRIED, not dropped. The old version rebuilt the querystring
  // from scratch out of `props`, which silently discarded ?scope / ?scopeId:
  // picking a trend-line scope and then clicking a cohort chip threw the scope
  // away, and the next reload showed a different trend line than the one on
  // screen. pushState (not replace) so Back walks these.
  const writeShallow = useCallback((mutate: (p: URLSearchParams) => void) => {
    const next = new URLSearchParams(window.location.search)
    mutate(next)
    const qs = next.toString()
    window.history.pushState(null, '', qs ? `${pathname}?${qs}` : pathname)
  }, [pathname])

  function pickCohort(c: CohortDimension) {
    // A page cursor from the previous cohort is meaningless in the new one.
    writeShallow((p) => { p.set('cohort', c); p.delete('page') })
  }
  function gotoPage(p: number) {
    writeShallow((params) => { if (p > 1) params.set('page', String(p)); else params.delete('page') })
  }

  // Data-scope filters DO refetch (they change the loaded dataset), so these
  // go through the router. Built from the live URL for the same carry-the-rest
  // reason as writeShallow; only the page cursor is dropped, because the row
  // set underneath it is about to change.
  const pushScope = useCallback((mutate: (p: URLSearchParams) => void) => {
    const params = new URLSearchParams(window.location.search)
    mutate(params)
    params.delete('page')
    const qs = params.toString()
    startTransition(() => router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false }))
  }, [router, pathname])

  function setClient(id: string | null) {
    pushScope((p) => { if (id) p.set('client', id); else p.delete('client') })
  }
  function clearCurriculum() {
    pushScope((p) => p.delete('curriculum'))
  }

  // Trend line scope is a data-scope (refetches a different snapshot series).
  function setLineScope(value: string) {
    pushScope((p) => {
      if (value === 'global') {
        p.set('scope', 'global')
        p.delete('scopeId')
      } else {
        const [scope, scopeId] = value.split(':')
        p.set('scope', scope)
        p.set('scopeId', scopeId)
      }
    })
  }
  const lineScopeValue = props.lineScope.scope === 'global' ? 'global' : `${props.lineScope.scope}:${props.lineScope.scopeId}`

  return (
    // The overlay keys off the data-scope transition (client / curriculum /
    // trend scope) — the only writes that still refetch. Cohort + page resolve
    // in-frame and never show it. Mirrors the Refreshers lens.
    <div className="relative" aria-busy={pending || undefined}>
      {pending && (
        <div className="absolute inset-0 z-20 flex items-start justify-center rounded-lg bg-white/60 pt-32">
          <span className="inline-flex items-center gap-2 rounded-full border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm" role="status">
            <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
            Loading…
          </span>
        </div>
      )}
      {/* header */}
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Onboarding &amp; Training — Analytics</h2>
          <p className="text-xs text-slate-500">Re-certification compliance across the active workforce · live snapshot</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {props.audience === 'guards' && <Select value={props.clientId ?? '__all__'} onValueChange={(v) => setClient(v === '__all__' ? null : v)}>
            <SelectTrigger className={cn(TAP_MD, 'h-9 w-[200px] text-sm')}>
              <SelectValue placeholder="All clients" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All clients</SelectItem>
              {props.clientOptions.map((c) => (
                <SelectItem key={c.id} value={c.id}>
                  {c.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>}
          {props.curriculumId && (
            <button
              onClick={clearCurriculum}
              className={cn('inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50', TAP_MD)}
            >
              Curriculum: {props.curriculumLabel ?? 'Selected'} <span aria-hidden>✕</span>
              <span className="sr-only">Clear curriculum filter</span>
            </button>
          )}
          <ListExportMenu<Record<string, unknown>>
            label="Onboarding & Training — Analytics"
            csv={{
              filename: `recert-analytics-${cohort}-${today}.csv`,
              columns: props.audience === 'office'
                ? ANALYTICS_CSV_COLUMNS.map((c) => c.field === 'guards' ? { ...c, label: 'Office staff' } : c)
                : ANALYTICS_CSV_COLUMNS,
              fetchRows: () =>
                exportRecertAnalyticsRows({ clientId: props.clientId, curriculumId: props.curriculumId, audience: props.audience, cohort }),
            }}
          />
        </div>
      </div>

      {/* KPI strip (reused SLAMetricStrip; deltas light up in PR7b) */}
      <SLAMetricStrip metrics={metrics} />

      {/* composition + aging */}
      <div className="mb-3.5 grid grid-cols-1 gap-3.5 lg:grid-cols-2">
        <WorkforceCompositionBar audience={props.audience} kpis={props.analytics.kpis} />
        <OverdueAgingBar audience={props.audience} aging={props.analytics.aging} overdue={props.analytics.kpis.overdue} />
      </div>

      {/* cadence-source callout */}
      <CadenceSourceCallout overrideOverdue={overrideOverdue} totalOverdueRows={totalOverdueRows} />

      {/* Compliance history is scoped to the selected audience. */}
      <div className="mt-3.5 grid grid-cols-1 gap-3.5 lg:grid-cols-2">
        <ComplianceTrendCard
          points={props.trendPoints}
          launchNote={props.launchNote}
          scopeControl={
            <Select value={lineScopeValue} onValueChange={setLineScope}>
              <SelectTrigger className={cn(TAP_MD, 'h-8 w-[200px] text-xs')}>
                <SelectValue placeholder="Global" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="global">Global (all)</SelectItem>
                {props.audience === 'office' && props.analytics.byPosition.map((p) => (
                  <SelectItem key={`position:${p.key}`} value={`position:${p.key}`}>
                    {p.label}
                  </SelectItem>
                ))}
                {props.clientOptions.map((c) => (
                  <SelectItem key={`client:${c.id}`} value={`client:${c.id}`}>
                    {c.name}
                  </SelectItem>
                ))}
                {props.curriculaOptions.map((c) => (
                  <SelectItem key={`curriculum:${c.id}`} value={`curriculum:${c.id}`}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <ThroughputCard rows={props.throughputRows} allAudiences={props.audience === 'office'} />
      </div>

      {/* cohort breakdown */}
      <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5" role="tablist" aria-label="Cohort dimension">
            {dimensions.map((d) => (
              <button
                key={d.id}
                type="button"
                id={`analytics-tab-${d.id}`}
                role="tab"
                aria-selected={cohort === d.id}
                aria-controls="analytics-cohort-panel"
                onClick={() => pickCohort(d.id)}
                className={cn(
                  cohort === d.id
                    ? 'rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 shadow-sm'
                    : 'rounded-md px-3 py-1.5 text-xs font-medium text-slate-500 hover:text-slate-700',
                  TAP_MD,
                )}
              >
                {d.label}
              </button>
            ))}
          </div>
          <span className="text-xs text-slate-400">Sorted worst-first · click a cohort to open it scoped</span>
        </div>

        <div className="overflow-x-auto" role="tabpanel" id="analytics-cohort-panel" aria-labelledby={`analytics-tab-${cohort}`}>
          {pageRows.length === 0 ? (
            <p className="py-10 text-center text-sm text-slate-400">No recurring certifications in this view.</p>
          ) : (
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b text-left text-[10.5px] uppercase tracking-wide text-slate-500">
                  <th className="px-2.5 py-2 font-bold">{col.colHeader}</th>
                  <th className="px-2.5 py-2 text-right font-bold">{props.audience === 'office' ? 'Office staff' : 'Guards'}</th>
                  <th className="px-2.5 py-2 text-right font-bold">Compliant</th>
                  <th className="px-2.5 py-2 text-right font-bold">Due soon</th>
                  <th className="px-2.5 py-2 text-right font-bold">Overdue</th>
                  <th className="px-2.5 py-2 text-right font-bold">
                    Compliance rate <span className="font-semibold normal-case text-slate-400">· ▏ = {RECERT_SLA_TARGET}% target</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r) => (
                  <tr key={r.key} className="border-b last:border-0 hover:bg-slate-50/60">
                    <td className="px-2.5 py-2.5 font-medium text-slate-900">
                      <Link href={cohortHref(cohort, r.key, props.audience)} className={cn('text-indigo-700 hover:underline', TAP_MD, 'inline-flex items-center md:inline')}>
                        {r.label}
                      </Link>
                    </td>
                    <td className="px-2.5 py-2.5 text-right tabular-nums">{r.totalGuards}</td>
                    <td className="px-2.5 py-2.5 text-right">
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-bold tabular-nums text-emerald-700">{r.compliant}</span>
                    </td>
                    <td className="px-2.5 py-2.5 text-right">
                      <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold tabular-nums text-amber-700">{r.dueSoon}</span>
                    </td>
                    <td className="px-2.5 py-2.5 text-right">
                      <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-bold tabular-nums text-red-700">{r.overdue}</span>
                    </td>
                    <td className="px-2.5 py-2.5">
                      <RateBulletCell rate={r.rate} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {rows.length > PAGE_SIZE && (
          <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
            <span>
              Showing {(clamped - 1) * PAGE_SIZE + 1}–{Math.min(clamped * PAGE_SIZE, rows.length)} of {rows.length}
            </span>
            <div className="flex items-center gap-1">
              <button type="button" disabled={clamped <= 1} onClick={() => gotoPage(clamped - 1)} className={cn('rounded-md border px-2.5 py-1 disabled:opacity-40', TAP_MD)}>
                Prev
              </button>
              <span className="px-2 tabular-nums">
                Page {clamped} / {totalPages}
              </span>
              <button type="button" disabled={clamped >= totalPages} onClick={() => gotoPage(clamped + 1)} className={cn('rounded-md border px-2.5 py-1 disabled:opacity-40', TAP_MD)}>
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      <p className="mt-3.5 text-[11px] text-slate-400">
        RBAC: this tab is gated by <code>requireAdminSection(&apos;training&apos;)</code> via the lens layout — same gate as Onboarding / Refreshers / Compliance.
      </p>
    </div>
  )
}
