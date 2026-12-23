import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { redirect } from 'next/navigation'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import NonComplianceDashboard from '@/components/reports/NonComplianceDashboard'
import {
  defaultPeriod,
  loadNonComplianceData,
} from '../../_shared/noncompliance-loader'
import { loadWritableDetachmentIds } from '../../_shared/noncompliance-write-scope'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canApproveDeviation } from '@/lib/deviations/approve-rights'
import { getHeadClientIds } from '@/lib/sa-scope/head'

export const metadata = { title: 'Planet Sports Non-compliance' }


export const revalidate = 30

export default async function NonCompliancePage({
  searchParams,
}: {
  searchParams: Promise<{
    sa?: string
    detachment?: string
    guard?: string
    q?: string
    periodStart?: string
    periodEnd?: string
  }>
}) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // React-cache()'d roles reader — dedupes with the dashboard layout's fetch
  // in the same request (this page also re-renders inside every
  // deviation-action POST, where each serial hop is felt twice).
  const roles = await getCurrentUserRoles()
  const isAdmin = isAdminRole(roles) || roles.includes('supervisor')
  const isSA = roles.includes('sa')
  if (!isAdmin && !isSA) redirect('/dashboard')

  const fallback = defaultPeriod()
  const periodStart = params.periodStart ?? fallback.start
  const periodEnd = params.periodEnd ?? fallback.end

  // Which rows get the Action menu: computed ONCE here (admin tier -> null = all; else the session's own-site scope; a failed
  // lookup -> [] = no menus). Independent of the read scope below, which is unchanged.
  const [writableDetachmentIds, result] = await Promise.all([
    loadWritableDetachmentIds(supabase, roles),
    loadNonComplianceData({
      supabase,
      userId: user.id,
      // The ADMIN TIER only: row-scoped RLS gives a supervisor (and an SA) just their own sites' rows, so the loader scopes them.
      isAdmin: isAdminRole(roles),
      isSA,
      // A head SA of this client keeps the whole client (the loader treats the admin tier OR head of the client as unscoped).
      headClientIds: isSA && !isAdminRole(roles) ? await getHeadClientIds() : [],
      clientName: 'Planet Sports',
      clientKind: 'planet-sports',
      viewerCanOpenInspection: canOpenSoundoffInspection(roles),
      saFilter: params.sa,
      detachmentFilter: params.detachment,
      guardFilter: params.guard,
      search: params.q,
      periodStart,
      periodEnd,
    }),
  ])

  return (
    <div>
      <PlanetSportsTabBar />
      <NonComplianceDashboard
        clientKind="planet-sports"
        summary={result.summary}
        pages={result.pages}
        allStart={result.allStart}
        search={result.search}
        lateStartUncheckedStores={result.lateStartUncheckedStores}
        saOptions={result.saOptions}
        detachments={result.detachments}
        // The SA dropdown is a read-scope control: only the admin tier or a head of this client (the loader's answer), not every supervisor / SA.
        isAdmin={result.canFilterBySa}
        // Approve… is a write: approveDeviation admits only the admin tier with view + edit on reports-sa (not an SA or supervisor).
        canApprove={canApproveDeviation(await getAdminAccess())}
        writableDetachmentIds={writableDetachmentIds}
        currentSaFilter={result.currentSaFilter}
        currentDetachment={params.detachment ?? ''}
        currentGuard={params.guard ?? ''}
        periodStart={result.periodStart}
        periodEnd={result.periodEnd}
        loadError={result.loadError}
        today={getRequestTodayPHT()}
      />
    </div>
  )
}
