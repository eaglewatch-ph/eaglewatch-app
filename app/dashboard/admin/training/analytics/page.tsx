// app/dashboard/admin/training/analytics/page.tsx
// The recert-compliance Analytics tab. View gate (requireAdminSection('training'))
// is applied by the parent training layout — same as the other lens tabs.
import Link from 'next/link'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { getRefresherDueSoonDaysStrict } from '@/lib/training/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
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
  // `cohort` and `page` are the client's alone (written shallow), so the server does not read them.
  searchParams: Promise<{ audience?: string; client?: string; curriculum?: string; scope?: string; scopeId?: string }>
}) {
  const sp = await searchParams
  const audience = sp.audience === 'office' ? 'office' as const : 'guards' as const
  const clientId = audience === 'office' ? null : sp.client ?? null
  const curriculumId = sp.curriculum ?? null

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

  const [main, clientRows, curriculaRows, pageTrend, lineTrendRead, throughputRows] = await Promise.all([
    Promise.all([loadRecertAnalytics({ clientId, curriculumId, audience }), getRefresherDueSoonDaysStrict(createAdminClient())])
      .then(([analytics, dueSoonDays]) => ({ analytics, dueSoonDays }))
      .catch((error: unknown) => {
        if (isNextRedirect(error)) throw error
        console.error('[training-analytics] the analytics did not load', { error })
        return null
      }),
    // The two filter lists fail on their own: without them the figures still show.
    audience === 'office' ? Promise.resolve([]) : getAllClients().catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-analytics] the client list did not load', { error })
      return null
    }),
    getAllCurricula().catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-analytics] the curriculum list did not load', { error })
      return null
    }),
    loadComplianceTrend({ audience, scope: pageScope.scope, scopeId: pageScope.scopeId, fromDay: trendFrom, toDay: today }),
    sameScope
      ? Promise.resolve(null)
      : loadComplianceTrend({ audience, scope: lineScope.scope, scopeId: lineScope.scopeId, fromDay: trendFrom, toDay: today }),
    loadRecertThroughput({ fromDay: throughputFrom, toDay: today }),
  ])
  // Not `??`: a line read that does not load must not fall back to another scope's history.
  const lineTrend = sameScope ? pageTrend : lineTrendRead
  // With both a client and a curriculum picked, the snapshots hold the curriculum across every client: nothing to compare with.
  const kpiDeltas = pageTrend && !(clientId && curriculumId) ? computeKpiDeltas(pageTrend, 28) : null
  // Trend scope selector options (plain {id,name}; getAllCurricula returns full rows).
  const curriculaOptions = (curriculaRows ?? []).map((c) => ({ id: c.id, name: c.name }))
  const clientOptions = clientRows ?? []
  const filtersLost = !clientRows || !curriculaRows

  const intro = audience === 'office' || filtersLost ? (
    <>
      {audience === 'office' && (
        <p className="text-sm text-muted-foreground">
          Showing <span className="font-medium">head-office</span> analytics (admins and
          managers).{' '}
          {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
          <Link href="/dashboard/admin/training/analytics" className="font-medium text-link hover:underline">
            Back to guard analytics
          </Link>
        </p>
      )}
      {filtersLost && <LoadFailedAlert what="the client and curriculum filters" />}
    </>
  ) : undefined
  if (!main) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="Training analytics" caption="Who is up to date on repeating training, as of now" />
        {intro}
        <LoadFailedAlert what="the training analytics" />
      </div>
    )
  }
  const { analytics, dueSoonDays } = main

  const curriculumLabel = curriculumId
    ? analytics.byCurriculum.find((c) => c.key === curriculumId)?.label ?? 'Curriculum'
    : null

  // Human label for the line scope selector's current value.
  const lineScopeLabel =
    lineScope.scope === 'global'
      ? 'Everyone'
      : lineScope.scope === 'client'
        ? clientOptions.find((c) => c.id === lineScope.scopeId)?.name ?? 'Client'
        : lineScope.scope === 'position'
          ? lineScope.scopeId ?? 'Position'
          : curriculaOptions.find((c) => c.id === lineScope.scopeId)?.name ?? 'Curriculum'

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <RecertAnalyticsClient
        audience={audience}
        introSlot={intro}
        analytics={analytics}
        dueSoonDays={dueSoonDays}
        clientOptions={clientOptions}
        curriculaOptions={curriculaOptions}
        clientId={clientId}
        curriculumId={curriculumId}
        curriculumLabel={curriculumLabel}
        initialCohort={cohortDimensionsFor(audience)[0].id}
        kpiDeltas={kpiDeltas}
        trendPoints={lineTrend}
        throughputRows={throughputRows}
        lineScope={lineScope}
        lineScopeLabel={lineScopeLabel}
        launchNote={audience === 'office' ? 'office history begins with the first daily record' : 'history begins at launch'}
      />
    </div>
  )
}
