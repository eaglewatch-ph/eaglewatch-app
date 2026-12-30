// app/dashboard/supervisors-portal/manhour-audits/trends/page.tsx
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { runInitialCrosscheckTrend } from '@/lib/manhour/crosscheck-trend-query'
import { CrosscheckTrendView } from '@/components/admin/manhour/CrosscheckTrendView'
import { fetchSupervisorCrosscheckTrend, resolveTrendScope } from './actions'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import type { RosterScopeParams } from '@/lib/supervisors-portal/scope'
import { resolveLabels } from '@/app/dashboard/admin/manhour/crosscheck-trends/actions'
import type { GroupBy } from '@/lib/manhour/crosscheck-trend'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Manhour Audit Trends' }


export const dynamic = 'force-dynamic'

export default async function SupervisorTrendsPage({
  searchParams,
}: {
  searchParams: Promise<RosterScopeParams>
}) {
  const params = await searchParams
  const todayIso = getRequestTodayPHT()
  const groupBy: GroupBy = 'detachment'

  const picked = await resolveTrendScope(params)
  if (!picked.ok) return <EmptyState title={picked.title} body={picked.body} />
  const detachmentIds = picked.scopeIds
  const supabase = await createClient()
  const scope = detachmentIds.length ? detachmentIds : ['00000000-0000-0000-0000-000000000000']
  const { numerator, observed, windowSize, autoExtended, latestViolationDate } = await runInitialCrosscheckTrend(supabase, {
    todayIso, groupBy, detachmentIds: scope,
  })
  const labels = await resolveLabels(supabase, groupBy, numerator.map((n) => n.group_key))

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <nav className="mb-4 inline-flex overflow-hidden rounded-md border border-gray-200 text-sm">
        <Link href={portalScopeHref(`${PORTAL_BASE}/manhour-audits`, params)} className={`inline-flex items-center px-3 py-1 text-gray-700 hover:bg-gray-50 ${TAP_ALWAYS}`}>Audits</Link>
        <span aria-current="page" className={`inline-flex items-center bg-indigo-600 px-3 py-1 text-white ${TAP_ALWAYS}`}>Trends</span>
      </nav>
      <h1 className="mb-3 text-lg font-semibold text-gray-900">My Crosscheck Trends</h1>
      {/* The view keeps its data in state, so a new header pick remounts it. */}
      <CrosscheckTrendView
        key={detachmentIds.join()}
        todayIso={todayIso}
        initial={{ numerator, observed, labels }}
        initialGroupBy={groupBy}
        groupByOptions={['detachment', 'violation_type', 'status']}
        fetcher={fetchSupervisorCrosscheckTrend.bind(null, params)}
        initialWindowSize={windowSize}
        autoExtended={autoExtended}
        latestViolationDate={latestViolationDate}
      />
    </div>
  )
}
