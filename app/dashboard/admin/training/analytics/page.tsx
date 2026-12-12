// app/dashboard/admin/training/analytics/page.tsx
// The recert-compliance Analytics tab. View gate (requireAdminSection('training'))
// is applied by the parent training layout — same as the other lens tabs.
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { loadComplianceTrend, loadRecertThroughput } from '@/lib/training/recert-snapshot'
import { computeKpiDeltas, type SnapshotScope } from '@/lib/training/recert-trend'
import { getAllClients, getAllCurricula } from '../loader'
import RecertAnalyticsClient from './RecertAnalyticsClient'
import { cohortDimensionsFor } from './recert-analytics-config'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Training Analytics' }


export const dynamic = 'force-dynamic'

const DAY_MS = 24 * 60 * 60 * 1000
/** YYYY-MM-DD `n` days before `day`. */
function daysBefore(day: string, n: number): string {
  return new Date(Date.parse(day + 'T00:00:00Z') - n * DAY_MS).toISOString().slice(0, 10)
}
/** First-of-month, `n` months before `day` (for the throughput window). */
function firstOfMonthBefore(day: string, n: number): string {
  const [y, m] = day.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 - n, 1))
  return d.toISOString().slice(0, 10)
}

export default async function TrainingAnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ audience?: string; cohort?: string; client?: string; curriculum?: string; page?: string; scope?: string; scopeId?: string }>
}) {
  const sp = await searchParams
  const audience = sp.audience === 'office' ? 'office' as const : 'guards' as const
  const clientId = audience === 'office' ? null : sp.client ?? null
  const curriculumId = sp.curriculum ?? null
  const dimensions = cohortDimensionsFor(audience)
  const cohort = dimensions.find((d) => d.id === sp.cohort)?.id ?? dimensions[0].id
  const page = Math.max(1, Number(sp.page) || 1)

  // KPI/deltas scope follows the PAGE filter; the trend line has its own scope.
  const pageScope: { scope: SnapshotScope; scopeId: string | null } = curriculumId
    ? { scope: 'curriculum', scopeId: curriculumId }
    : clientId
      ? { scope: 'client', scopeId: clientId }
      : { scope: 'global', scopeId: null }
  const scopes: SnapshotScope[] = audience === 'office' ? ['global', 'position', 'curriculum'] : ['global', 'client', 'curriculum']
  const urlScope = scopes.find((s) => s === sp.scope && (s === 'global' || sp.scopeId))
  const lineScope: { scope: SnapshotScope; scopeId: string | null } = urlScope
    ? { scope: urlScope, scopeId: urlScope === 'global' ? null : (sp.scopeId ?? null) }
    : pageScope
  const sameScope = lineScope.scope === pageScope.scope && (lineScope.scopeId ?? null) === (pageScope.scopeId ?? null)

  const today = getRequestTodayPHT()
  const trendFrom = daysBefore(today, 120)
  const throughputFrom = firstOfMonthBefore(today, 11) // last 12 months inclusive

  const [analytics, clientOptions, curriculaRows, pageTrend, lineTrendMaybe, throughputRows] = await Promise.all([
    loadRecertAnalytics({ clientId, curriculumId, audience }),
    audience === 'office' ? Promise.resolve([]) : getAllClients(),
    getAllCurricula(),
    loadComplianceTrend({ audience, scope: pageScope.scope, scopeId: pageScope.scopeId, fromDay: trendFrom, toDay: today }),
    sameScope
      ? Promise.resolve(null)
      : loadComplianceTrend({ audience, scope: lineScope.scope, scopeId: lineScope.scopeId, fromDay: trendFrom, toDay: today }),
    loadRecertThroughput({ fromDay: throughputFrom, toDay: today }),
  ])
  const lineTrend = lineTrendMaybe ?? pageTrend
  const kpiDeltas = computeKpiDeltas(pageTrend, 28)
  // Trend scope selector options (plain {id,name}; getAllCurricula returns full rows).
  const curriculaOptions = curriculaRows.map((c) => ({ id: c.id, name: c.name }))

  const curriculumLabel = curriculumId
    ? analytics.byCurriculum.find((c) => c.key === curriculumId)?.label ?? 'Curriculum'
    : null

  // Human label for the line scope selector's current value.
  const lineScopeLabel =
    lineScope.scope === 'global'
      ? 'All clients & curricula (global)'
      : lineScope.scope === 'client'
        ? clientOptions.find((c) => c.id === lineScope.scopeId)?.name ?? 'Client'
        : lineScope.scope === 'position'
          ? lineScope.scopeId ?? 'Position'
          : curriculaOptions.find((c) => c.id === lineScope.scopeId)?.name ?? 'Curriculum'

  return (
    <div className="p-4 md:p-6">
      {audience === 'office' && (
        <p className="mb-4 text-sm text-slate-600">
          Showing <span className="font-medium">head-office</span> analytics (admins and
          managers).{' '}
          {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
          <a href="/dashboard/admin/training/analytics" className="font-medium text-indigo-600 hover:underline">
            Back to guard analytics
          </a>
        </p>
      )}
      <RecertAnalyticsClient
        audience={audience}
        analytics={analytics}
        clientOptions={clientOptions}
        curriculaOptions={curriculaOptions}
        clientId={clientId}
        curriculumId={curriculumId}
        curriculumLabel={curriculumLabel}
        initialCohort={cohort}
        initialPage={page}
        kpiDeltas={kpiDeltas}
        trendPoints={lineTrend}
        throughputRows={throughputRows}
        lineScope={lineScope}
        lineScopeLabel={lineScopeLabel}
        launchNote={audience === 'office' ? 'office history begins with the first office snapshot' : 'history begins at launch'}
      />
    </div>
  )
}
