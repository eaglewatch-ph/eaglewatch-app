import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import ManhoursDeviationView from '@/components/reports/ManhoursDeviationView'
import { loadManhourDeviationData } from '../../_shared/manhour-deviation-loader'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { getHeadClientIds } from '@/lib/sa-scope/head'

export const metadata = { title: 'Planet Sports Manhour Deviation' }


export const revalidate = 30

export default async function ManhoursDeviationPage({
  searchParams,
}: {
  searchParams: Promise<{ periodStart?: string; periodEnd?: string; det?: string; shift?: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  const isAdminTier = isAdminRole(roles)
  const isAdmin = isAdminTier || roles.includes('supervisor')
  const isSA    = roles.includes('sa')
  // Role gate (was missing — any signed-in account, including a plain guard,
  // could open this page). Mirrors the admin twin
  // /admin/manhour/manpower-deviation: isAdmin above already includes
  // supervisors, so the admitted set is supervisor + admin tier + SA. Deliberately
  // NOT requireSaOrAdmin() — that helper does not admit supervisors.
  if (!isAdmin && !isSA) redirect('/dashboard')

  // Mixed form — this page admits SAs, who hold no classifications at all,
  // alongside admins. getAdminAccess() works for any session (it's not
  // itself a gate).
  const sectionAccess = await getAdminAccess()
  const canEditMasterLists = sectionAccess ? (!sectionAccess.isAdmin || canEditSection(sectionAccess, 'master-lists')) : false

  const past30 = addDaysPHT(getRequestTodayPHT(), -30)

  // Run manhour data + discipline sidebar query in parallel. The sidebar
  // only shows when a specific detachment is selected via ?det=<id>.
  const [manhourData, disciplineSidebarRes] = await Promise.all([
    loadManhourDeviationData({
      supabase,
      userId: user.id,
      // The ADMIN TIER only: row-scoped RLS gives a supervisor (and an SA) just their own sites' rows, so the loader scopes them.
      isAdmin: isAdminTier,
      isSA,
      headClientIds: isSA && !isAdminTier ? await getHeadClientIds() : [],
      clientName: 'Planet Sports',
      detFilter: params.det,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      defaultPeriodMode: 'currentPayroll',
    }),
    params.det
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any)
          .from('guard_movement_reports')
          .select('id, effective_date, guard_id, rbtd_violation_count, employees!guard_id(full_name)')
          .eq('detachment_id', params.det)
          .eq('movement_type', 'request_back_to_duty')
          .eq('rbtd_is_discipline_case', true)
          .gte('effective_date', past30)
          .order('effective_date', { ascending: false })
          .limit(10)
      : Promise.resolve({ data: null }),
  ])

  const { blocks, periods, periodStart, periodEnd, countedThrough, shiftsStillOpen, closedStoresWithIdofHours, allDetachments, saBucketsError } = manhourData
  const recentDisciplineCases = (disciplineSidebarRes.data ?? []) as Array<{
    id: string
    effective_date: string
    guard_id: string
    rbtd_violation_count: number | null
    employees: { full_name: string | null } | null
  }>

  return (
    <div>
      <PlanetSportsTabBar />
      {/* Layout: sidebar + main, or full-width when no sidebar data */}
      <div className={recentDisciplineCases.length > 0 ? 'flex gap-4 items-start px-6 pb-6' : ''}>
        <div className={recentDisciplineCases.length > 0 ? 'flex-1 min-w-0' : ''}>
          <ManhoursDeviationView
            blocks={blocks}
            periods={periods}
            periodStart={periodStart}
            periodEnd={periodEnd}
            countedThrough={countedThrough}
            shiftsStillOpen={shiftsStillOpen}
            closedStoresWithIdofHours={closedStoresWithIdofHours}
            detFilter={params.det ?? ''}
            shiftFilter={params.shift ?? ''}
            allDetachments={allDetachments}
            isAdmin={isAdmin}
            viewerIsAdmin={isAdminTier}
            canOpenClients={isAdminTier && canViewSection(sectionAccess, 'clients')}
            userId={user.id}
            canEditTimes={canEditMasterLists}
            saBucketsError={saBucketsError}
            today={getRequestTodayPHT()}
          />
        </div>

        {recentDisciplineCases.length > 0 && (
          <aside className="shrink-0 w-72 rounded-lg border border-amber-200 bg-amber-50 p-3 mt-6">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-700 mb-2">
              Recent Discipline-Case RBTDs (past 30d)
            </h3>
            <ul className="space-y-1.5 text-sm">
              {recentDisciplineCases.map((c) => (
                <li key={c.id}>
                  <Link
                    href={`/dashboard/admin/deployment/guard-movement/${c.id}`}
                    className="text-blue-700 hover:underline"
                  >
                    {c.employees?.full_name ?? 'a guard'}
                  </Link>
                  <span className="text-xs text-gray-500 ml-2">
                    &middot; {c.effective_date} &middot; {c.rbtd_violation_count ?? 0} violation(s)
                  </span>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>
    </div>
  )
}
