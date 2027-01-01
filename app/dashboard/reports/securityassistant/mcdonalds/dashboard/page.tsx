// app/dashboard/reports/securityassistant/mcdonalds/dashboard/page.tsx
//
// McDonald's Dashboard = the full Stores analytics page (the old Stores tab
// redirects here). A real SA — or an admin viewing ?as=<SA> — gets their task
// home ("My day") on top; an admin without ?as= gets a slim "View as SA" bar.
// ?from/?to (trend range) and ?asof (IDOF authorization date) are server-read; store-list keys are client-only:
// a link that carries one is forwarded to Territories (territoriesForwardHref), where the store list lives.
import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { SaHomeView } from '@/components/sa-home/SaHomeView'
import { SubjectHomePicker } from '@/components/dashboard/role-home/SubjectHomePicker'
import { requireSaOrAdminPage } from '@/lib/auth'
import McdoStoresAnalytics from '@/components/store-shifts/McdoStoresAnalytics'
import { AnalyticsSkeleton, SaHomeSkeleton } from '@/components/store-shifts/AnalyticsSkeleton'
import DashboardHeading from '@/components/store-shifts/DashboardHeading'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { normalizeAsOf } from '@/lib/store-shifts/date-range'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { territoriesForwardHref } from '@/lib/sa-territories/dashboard-links'

export const metadata = { title: "McDonald's Dashboard" }
export const dynamic = 'force-dynamic'

export default async function McDonaldsDashboardPage({
  searchParams,
}: { searchParams: Promise<{ preview?: string; as?: string; from?: string; to?: string; asof?: string | string[] }> }) {
  await requireSectionViewPage('reports-sa')
  // Friendly denial (supervisor following an old link → home, not Forbidden); the gate's own role read also says who is viewing.
  const access = await requireSaOrAdminPage()
  const params = await searchParams
  const forward = territoriesForwardHref('mcdo', params)
  if (forward) redirect(forward)
  const { as, from, to, asof } = params
  const showSaHome = access.isSa || (access.isAdmin && !!as)
  const today = getRequestTodayPHT()

  return (
    <>
      <McDonaldsTabBar />
      {/* The SA home renders a viewport-fixed phone bottom bar; this wrapper
          (not SaHomeView's) carries the clearance so the content at the very
          bottom stays reachable above it. */}
      <div className={showSaHome ? 'pb-24 md:pb-6' : undefined}>
        <div className="px-4 pt-4 md:px-6 md:pt-6">
          <DashboardHeading client="mcdonalds" today={today} asOf={normalizeAsOf(asof, today).date} />
        </div>
        {showSaHome ? (
          <div className="px-4 pt-4 md:px-6 md:pt-6">
            <Suspense fallback={<SaHomeSkeleton />}>
              <SaHomeView searchParams={searchParams} forcedClient="McDonalds" variant="dashboard" />
            </Suspense>
          </div>
        ) : access.isAdmin ? (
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
