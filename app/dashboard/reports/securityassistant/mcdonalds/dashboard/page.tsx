// app/dashboard/reports/securityassistant/mcdonalds/dashboard/page.tsx
//
// McDonald's Dashboard = the full Stores analytics page (the old Stores tab
// redirects here). A real SA — or an admin viewing ?as=<SA> — gets their task
// home ("My day") on top; an admin without ?as= gets a slim "View as SA" bar.
// ?from/?to (trend range) and ?asof (IDOF authorization date) are server-read; store-list keys are client-only.
import { Suspense } from 'react'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { SaHomeView } from '@/components/sa-home/SaHomeView'
import { SubjectHomePicker } from '@/components/dashboard/role-home/SubjectHomePicker'
import { requireSaOrAdminPage } from '@/lib/auth'
import { resolveDashboardViewer } from '@/lib/store-shifts/dashboard-viewer'
import McdoStoresAnalytics from '@/components/store-shifts/McdoStoresAnalytics'
import { AnalyticsSkeleton, SaHomeSkeleton } from '@/components/store-shifts/AnalyticsSkeleton'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: "McDonald's Dashboard" }
export const dynamic = 'force-dynamic'

export default async function McDonaldsDashboardPage({
  searchParams,
}: { searchParams: Promise<{ preview?: string; as?: string; from?: string; to?: string; asof?: string | string[] }> }) {
  await requireSectionViewPage('reports-sa')
  // Friendly denial first (supervisor following an old link → home, not Forbidden).
  const viewer = await resolveDashboardViewer()
  await requireSaOrAdminPage()
  const { as, from, to, asof } = await searchParams
  const showSaHome = viewer.isSa || (viewer.isAdminViewer && !!as)

  return (
    <>
      <McDonaldsTabBar />
      {/* The SA home renders a viewport-fixed phone bottom bar; this wrapper
          (not SaHomeView's) carries the clearance so the store-list pager at
          the very bottom stays reachable above it. */}
      <div className={showSaHome ? 'pb-24 md:pb-6' : undefined}>
        {showSaHome ? (
          <div className="px-4 pt-4 md:px-6 md:pt-6">
            <Suspense fallback={<SaHomeSkeleton />}>
              <SaHomeView searchParams={searchParams} forcedClient="McDonalds" variant="dashboard" />
            </Suspense>
          </div>
        ) : viewer.isAdminViewer ? (
          <div className="px-4 pt-4 md:px-6">
            <SubjectHomePicker role="sa" currentAsId="" />
          </div>
        ) : null}
        <Suspense fallback={<AnalyticsSkeleton />}>
          <McdoStoresAnalytics from={from} to={to} asof={asof} />
        </Suspense>
      </div>
    </>
  )
}
