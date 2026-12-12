import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { isAdminRole } from '@/lib/roles'
import OtherActivitiesDashboard, { type Row } from './OtherActivitiesDashboard'
import OtherActivitiesFilterBar from './OtherActivitiesFilterBar'
import DraftResumePill from '@/components/forms/DraftResumePill'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'

export const metadata = { title: 'Other Activities' }


const PAGE_SIZE_OPTIONS = [10, 25, 50, 100]
const DEFAULT_PAGE_SIZE = 25

interface SearchParams {
  category?: string
  sa?: string
  from?: string
  to?: string
  page?: string
  pageSize?: string
}

export default async function SAOtherActivitiesListPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // React-cache()'d — the dashboard layout already fetches roles in this same
  // render pass, so this resolves without an extra round-trip.
  const roles = await getCurrentUserRoles()
  // Read scope (every submitter + the SA column/filter) follows the role tier
  // (isAdminRole), not the write-time-injected 'admin' role. isAdmin gates the row
  // edit/delete actions, whose server actions check the admin tier too.
  const isElevated = isAdminRole(roles) || roles.includes('supervisor')
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(roles)
  // Owner decision 2026-10-07: only SAs and the admin tier may FILE an Other
  // Activity. A supervisor who is not an SA still views the list, but is offered
  // no way into the (redirecting) /new page.
  const canFile = canOpenSoundoffInspection(roles)

  const params = await searchParams
  const page = Math.max(1, parseInt(params.page ?? '1', 10))
  const pageSize = (() => {
    const n = parseInt(params.pageSize ?? String(DEFAULT_PAGE_SIZE), 10)
    return PAGE_SIZE_OPTIONS.includes(n) ? n : DEFAULT_PAGE_SIZE
  })()
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1

  let q = (supabase as any)
    .from('sa_other_activities_with_prev')
    .select(
      'id, created_at, activity_date, end_date, category, time_in, time_out, travel_time_mins, time_spent_mins, actual_time_spent_mins, detachment_id, description, findings, photo_url, latitude, longitude, sa_id, previous_activity_at, detachments(name), employees!sa_id(full_name)',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })
    .range(from, to)

  if (!isElevated)                     q = q.eq('submitted_by', user.id)
  if (params.category)                 q = q.eq('category', params.category)
  if (params.sa && isElevated)         q = q.eq('sa_id', params.sa)
  if (params.from)                     q = q.gte('activity_date', params.from)
  if (params.to)                       q = q.lte('activity_date', params.to)

  // Rows + SA filter options in one parallel round-trip. The SA options only
  // feed the elevated-only SA filter (FilterBar hides it otherwise), so plain
  // SAs skip that query entirely.
  const [{ data: rows, count }, { data: assignedRows }] = await Promise.all([
    q,
    isElevated
      ? (supabase as any)
          .from('detachment_supervisors')
          .select('position, employees!employee_id(id, full_name, employee_type)')
          .eq('position', 'Security Assistant')
      : Promise.resolve({ data: [] }),
  ])
  const records = (rows ?? []) as Row[]
  const totalCount = count ?? 0
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))

  const seen = new Set<string>()
  const saOptions: { id: string; name: string }[] = []
  for (const r of (assignedRows ?? []) as any[]) {
    const e = r.employees
    if (!e || e.employee_type !== 'sa' || seen.has(e.id)) continue
    seen.add(e.id)
    saOptions.push({ id: e.id, name: e.full_name })
  }
  saOptions.sort((a, b) => a.name.localeCompare(b.name))

  function buildHref(overrides: Partial<SearchParams>): string {
    const next = new URLSearchParams()
    const merged: Record<string, string> = {}
    if (params.category) merged.category = params.category
    if (params.sa)       merged.sa       = params.sa
    if (params.from)     merged.from     = params.from
    if (params.to)       merged.to       = params.to
    if (params.page)     merged.page     = params.page
    if (params.pageSize) merged.pageSize = params.pageSize
    Object.assign(merged, overrides)
    for (const [k, v] of Object.entries(merged)) if (v) next.set(k, v)
    const qs = next.toString()
    return qs ? `?${qs}` : '?'
  }

  return (
    <div>
      <div className="p-6 space-y-6">
        <div className="flex items-start justify-between">
          <div>
            <h1 className="text-xl font-bold text-gray-900">Other Activities</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {isElevated ? 'All submissions.' : 'Your submissions.'}
            </p>
          </div>
          {canFile && (
            <Link
              href="/dashboard/reports/securityassistant/inspection/other/new"
              className={`bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-blue-700 transition-colors inline-flex items-center ${TAP_ALWAYS}`}
            >
              + New Activity
            </Link>
          )}
        </div>

        {canFile && (
          <DraftResumePill formId="sa-other-activity" userId={user.id} resumeHref="/dashboard/reports/securityassistant/inspection/other/new" />
        )}

        <OtherActivitiesFilterBar
          saOptions={saOptions}
          isElevated={isElevated}
          initial={{
            category: params.category,
            sa: params.sa,
            from: params.from,
            to: params.to,
          }}
        />

        <OtherActivitiesDashboard
          records={records}
          isElevated={isElevated}
          isAdmin={isAdmin}
          canFile={canFile}
          page={page}
          pageSize={pageSize}
          totalCount={totalCount}
          totalPages={totalPages}
          buildHref={buildHref}
        />
      </div>
    </div>
  )
}
