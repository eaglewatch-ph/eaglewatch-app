import { Suspense } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { redirect } from 'next/navigation'
import InspectionDashboard, { type FullInspectionRow } from '@/components/reports/InspectionDashboard'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'
import { Skeleton } from '@/components/ui/skeleton'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'
import DraftResumePill from '@/components/forms/DraftResumePill'
import { ADMIN_TIER_ROLES, isAdminRole, activeRolesOf } from '@/lib/roles'
import { softDeleteInspectionsPsSp } from '@/app/dashboard/admin/reports-trash/actions'
import { fetchAllRows, FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { withHasAuthorized } from '@/lib/soundoff/inspection-authorized'
import InspectionLoadFailed from '@/components/reports/InspectionLoadFailed'
import { fetchMonthlyScores } from '@/lib/inspections/monthly-scores'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { canOpenSoundoffInspection, INSPECTION_DETAIL_BASE, INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import { scopePsDetInspections } from '@/lib/soundoff/ps-det-inspections'
import {
  baselineInspectionRange, hasInspectionWindow, inspectionFilterKey, resolveInspectionRange, validWindowBound, type InspectionListFilters,
} from '@/lib/soundoff/inspection-list-filters'
import { dataOrThrow, readInspectionRows, readLiveShareIds } from '@/lib/soundoff/inspection-list-read'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'Sound-off & Inspection — Planet Sports' }


export default async function SAInspectionSPListPage({
  searchParams,
}: {
  searchParams?: Promise<InspectionListFilters>
}) {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isAdmin = isAdminRole(roles)
  // READ scope + label only (all rows vs the viewer's own): the whole admin tier
  // — admin, super_admin, department_manager — matches the Sound-off tab's isAdmin;
  // supervisor stays in on purpose (spec §4). Delete rights use isAdmin /
  // ownership in InspectionDashboard, never this flag.
  const isElevated = isAdmin || roles.includes('supervisor')

  // Owner decision 2026-10-05: the tabs are for SAs + admins only. A redirect,
  // not a throw — a thrown Forbidden renders the 500 crash screen (EWIAPP-1Q).
  if (!canOpenSoundoffInspection(roles)) redirect('/dashboard')

  const sp = (await searchParams) ?? {}

  return (
    <div className={WIDE_PAGE_NOPAD}>
      <SoundoffInspectionHeader />
      <div className="p-4 sm:p-6 space-y-6">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Inspection — Single Post</h2>
            <p className="text-sm text-gray-500 mt-0.5">{isElevated ? 'All submissions.' : 'Your submissions.'}</p>
          </div>
          <Link
            href={`${INSPECTION_DETAIL_BASE.planet_sports}/new`}
            className={`inline-flex items-center bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-blue-700 transition-colors ${TAP_ALWAYS}`}
          >
            + New Inspection
          </Link>
        </div>

        {hasInspectionWindow(sp) && (
          <p className="text-sm text-gray-600">
            Showing inspections visited during one sound-off duty window.{' '}
            {/* tap-ok: inline link inside a sentence — growing it breaks the line box */}
            <Link href={INSPECTION_LIST_PATH.planet_sports} className="font-medium text-blue-700 hover:underline">Show all</Link>
          </p>
        )}

        <DraftResumePill formId="sa-inspection-sp-ps" userId={user.id} resumeHref={`${INSPECTION_DETAIL_BASE.planet_sports}/new`} />

        <Suspense fallback={<DashboardSkeleton />}>
          <DashboardSection userId={user.id} isElevated={isElevated} isAdmin={isAdmin} filters={sp} />
        </Suspense>

        <Suspense fallback={null}>
          <OlderDetInspectionsLink userId={user.id} isElevated={isElevated} />
        </Suspense>
      </div>
    </div>
  )
}

async function DashboardSection({
  userId, isElevated, isAdmin, filters,
}: { userId: string; isElevated: boolean; isAdmin: boolean; filters: InspectionListFilters }) {
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // The calendar range (?start=&end=, default: the last 14 days or the duty window's days) is applied HERE, on inspected_at, so
  // every figure below comes from one complete row set for it.
  const range = resolveInspectionRange(filters, today)
  const baselineRange = baselineInspectionRange(filters, today)

  // One viewer/page scope for the monthly trend read: the same filters the rows read applies (the trend ignores the calendar range).
  const scope = {
    submittedBy: isElevated ? undefined : userId,
    saId: filters.sa_id,
    storeId: filters.store_id,
    from: validWindowBound(filters.from),
    to: validWindowBound(filters.to),
  }

  // Any failed read below fails the section (fixed retry text): a failed page, store list or coverage read must never render as
  // zeros or as "no inspections".
  let loaded
  try {
    const { data: psClient, error: clientError } = await supabase
      .from('clients').select('id').eq('name', 'Planet Sports').single()
    // .single() errors on zero rows too (PGRST116): only a transport / policy failure is a failed read, as before.
    if (clientError && clientError.code !== 'PGRST116') throw new FetchAllRowsError(clientError)
    const psId = (psClient as { id: string } | null)?.id

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const storesQuery = (supabase as any)
      .from('detachments')
      .select('id, name, ds_count, ns_count, start_date, augment_count, client_id')
      .eq('status', 'single_post')
      .order('name')

    const [
      records,
      stores,
      employees,
      adminProfiles,
      clients,
      saAssignmentsData,
      monthlyScores,
    ] = await Promise.all([
      readInspectionRows<FullInspectionRow>(supabase, 'sa_inspections_planet_sports_sp', { userId, isElevated, filters, range }),
      Promise.resolve(psId ? storesQuery.eq('client_id', psId) : storesQuery).then(dataOrThrow),
      Promise.resolve(supabase.from('employees').select('id, full_name, user_id').eq('employee_type', 'sa' as never)
        .not('status', 'in', '(resigned,dismissed,deceased,awol_permanent,backout,awol_confirmed)').order('full_name')).then(dataOrThrow),
      Promise.resolve(supabase.from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES])).then(dataOrThrow),
      Promise.resolve(supabase.from('clients').select('id, name').order('name')).then(dataOrThrow),
      // Page the assignments (both reads have an `id`): an unpaged read stops at 1,000 rows and a wrong coverage figure must not render.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetchAllRows<{ detachment_id: string; employee_id: string }>(() => (supabase as any)
        .from('detachment_supervisors')
        .select('detachment_id, employee_id')
        .eq('position', 'Security Assistant')),
      // The 6-month score trend: read apart from the rows (it must not depend on the selected range). undefined on a failed read
      // (the dashboard then says the trend is unavailable); never rejects.
      fetchMonthlyScores(supabase, { client: 'planet_sports', today, scope }),
    ])
    // has_authorized per store for the "Unguarded Posts" list: the per-store IDOF source rule (CLAUDE.md invariant #3) over the
    // stores' own IDOF rows, so an IDOF that nets to 0 today shows unguarded. A failed read fails the section like the rest.
    const storesWithAuth = await withHasAuthorized(
      supabase,
      (stores ?? []) as Array<{ id: string; name: string; ds_count: number; ns_count: number; start_date: string | null; augment_count: number; client_id: string | null }>,
      today,
    )
    loaded = { records, stores, storesWithAuth, employees, adminProfiles, clients, saAssignmentsData, monthlyScores }
  } catch (error) {
    console.error('[sp-inspection-list] read failed', { kind: 'planet_sports', error })
    return <InspectionLoadFailed />
  }
  const { records, stores, storesWithAuth, employees, adminProfiles, clients, saAssignmentsData, monthlyScores } = loaded

  const adminUserIds = new Set((adminProfiles ?? []).map((p) => p.id))
  const nonAdminSaEmployees = (employees ?? []).filter(
    (e): e is { id: string; full_name: string; user_id: string | null } =>
      !e.user_id || !adminUserIds.has(e.user_id),
  )

  const storeIdSet = new Set(((stores ?? []) as { id: string }[]).map((s) => s.id))
  const saStoreAssignments = (saAssignmentsData ?? [])
    .filter((a) => storeIdSet.has(a.detachment_id))
    .map((a) => ({ sa_id: a.employee_id, store_id: a.detachment_id }))

  // Restrict to SAs assigned to a Planet Sports detachment OR who filed an
  // inspection at one — keeps non-Planet-Sports SAs out of the Unassigned
  // group on this page.
  const relevantSaIds = new Set<string>([
    ...saStoreAssignments.map((a) => a.sa_id),
    ...records.map((r) => r.sa_id).filter((x): x is string => !!x),
  ])
  const saEmployees = nonAdminSaEmployees.filter((e) => relevantSaIds.has(e.id))

  // "Link live" chips — read over the loaded rows' ids via the admin client (inspection_share_tokens is admin-RLS-only), chunked.
  // undefined (a failed read) = no chips rather than a wrong set.
  const liveShareIds = await readLiveShareIds(
    () => createAdminClient(), 'ps_sp', Array.from(new Set(records.map((r) => r.id))), new Date(getRequestNow()).toISOString(),
  )

  return (
    <InspectionDashboard
      allRecords={records}
      isElevated={isElevated}
      isAdmin={isAdmin}
      currentUserId={userId}
      softDelete={softDeleteInspectionsPsSp}
      trashTab="inspection_ps_sp"
      auditResource="sa_inspection_ps_sp"
      viewUrlPrefix={INSPECTION_DETAIL_BASE.planet_sports}
      brand="planet_sports"
      stores={storesWithAuth}
      clients={clients ?? []}
      employees={saEmployees as { id: string; full_name: string }[]}
      saStoreAssignments={saStoreAssignments}
      liveShareIds={liveShareIds}
      monthlyScores={monthlyScores}
      range={{ start: range.start, end: range.end }}
      baselineRange={baselineRange}
      urlFilters={{ sa_id: filters.sa_id, from: filters.from, to: filters.to, store_id: filters.store_id }}
      scopeStoreId={filters.store_id}
      key={inspectionFilterKey(filters)}
      today={today}
    />
  )
}

function DashboardSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-20 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-10 w-full rounded-lg" />
      <div className="bg-white rounded-xl border border-gray-200 p-0 overflow-hidden">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 border-b border-gray-100 last:border-0 px-4 py-3">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-16 ml-auto" />
          </div>
        ))}
      </div>
    </div>
  )
}

// The Planet Sports detachment list has no tab: no Planet Sports site is an
// operational detachment any more (2026-10-05). Its old reports stay one
// click away; the link disappears when the viewer has none.
async function OlderDetInspectionsLink({ userId, isElevated }: { userId: string; isElevated: boolean }) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base = (supabase as any)
    .from('sa_inspections_planet_sports_det')
    .select('id', { count: 'exact', head: true })
  const { count, error } = await scopePsDetInspections(base, { userId, isElevated })
  // supabase-js resolves errors instead of throwing — a failed count just hides the link.
  if (error || !count) return null
  // N is the full visible count; the list it opens caps at 500 rows (fine at ~10 rows today).
  return (
    <div className="pt-2">
      <Link
        href={INSPECTION_LIST_PATH.planet_sports_det}
        className={`inline-flex items-center text-sm text-gray-500 hover:text-blue-700 hover:underline ${TAP_ALWAYS}`}
      >
        Older detachment inspections ({count}) →
      </Link>
    </div>
  )
}
