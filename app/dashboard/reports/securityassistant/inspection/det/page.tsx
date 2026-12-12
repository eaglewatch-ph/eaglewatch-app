import { Suspense } from 'react'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'
import DetInspectionDashboard, { type DetRow } from '@/components/reports/inspection/DetInspectionDashboard'
import { softDeleteInspectionsDet } from '@/app/dashboard/admin/reports-trash/actions'
import { Skeleton } from '@/components/ui/skeleton'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import DraftResumePill from '@/components/forms/DraftResumePill'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { detachmentFilterOptions } from '@/lib/soundoff/ps-det-inspections'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'Sound-off & Inspection — Other Detachments' }


export default async function SAInspectionDetListPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  // Owner decision 2026-10-06: Other-Detachments inspections are for SAs and the
  // admin tier. Redirect (never throw) so a pure supervisor lands on the dashboard.
  if (!canOpenSoundoffInspection(roles)) redirect('/dashboard')
  // Read scope by role tier (isAdminRole), not the write-time-injected 'admin' role.
  const isElevated = isAdminRole(roles) || roles.includes('supervisor')
  const isAdmin = isAdminRole(roles)

  return (
    <div className={WIDE_PAGE_NOPAD}>
      <SoundoffInspectionHeader />
      <div className="p-4 sm:p-6 space-y-6">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-gray-900">Inspection — Other Detachments</h2>
            <p className="text-sm text-gray-500 mt-0.5">
              All submissions for Non-Single Post Detachments
            </p>
          </div>
          <Link
            href="/dashboard/reports/securityassistant/inspection/det/new"
            className={`bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-blue-700 transition-colors inline-flex items-center ${TAP_ALWAYS}`}
          >
            + New Inspection
          </Link>
        </div>

        <DraftResumePill formId="sa-inspection-det-mcdo" userId={user.id} resumeHref="/dashboard/reports/securityassistant/inspection/det/new" />

        <Suspense fallback={<DashboardSkeleton />}>
          <DashboardSection userId={user.id} isElevated={isElevated} isAdmin={isAdmin} />
        </Suspense>
      </div>
    </div>
  )
}

async function DashboardSection({ userId, isElevated, isAdmin }: { userId: string; isElevated: boolean; isAdmin: boolean }) {
  const supabase = await createClient()

  // Exclude Planet Sports detachments — those have their own list, the tabless
  // detachment list under Sound-off & Inspection (INSPECTION_LIST_PATH
  // .planet_sports_det). This page is the catchall for everyone else.
  const { data: psClient } = await supabase
    .from('clients').select('id').eq('name', 'Planet Sports').single()
  const psId = (psClient as { id: string } | null)?.id

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let detQuery = (supabase as any)
    .from('detachments')
    .select('id, name, client_id')
    .eq('status', 'operational')
    .order('name')
  if (psId) detQuery = detQuery.neq('client_id', psId)
  const { data: detOptions } = await detQuery
  const operationalOptions = (detOptions ?? []) as { id: string; name: string }[]

  let query = (supabase as any)
    .from('sa_inspections_det')
    .select('id, submitted_at, inspected_at, visit_date, end_date, time_in, time_out, submitted_by, total_violations, review_status, reviewer_notes, detachment_id, sa_id, detachments(name, client_id), security_assistants:employees!sa_id(full_name)')
    .order('inspected_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(500)
    .is('deleted_at', null)
  if (!isElevated) query = query.eq('submitted_by', userId)

  const { data } = await query
  const all = (data ?? []) as (DetRow & { detachments: { name: string; client_id: string } | null })[]
  // Every row the viewer may see — NOT only rows at currently-operational sites
  // (terminated / single_post sites keep their history). The one exclusion is
  // Planet Sports sites, which belong on the Planet Sports detachment list.
  const records = all.filter((r) => !psId || r.detachments?.client_id !== psId)
  // The site filter unions the operational sites with the sites the rows are at,
  // so a row at a non-operational site can still be filtered by its own site.
  const detachmentOptions = detachmentFilterOptions(operationalOptions, records)

  // "Link live" chips — batch read over visible inspection ids via admin client
  // (inspection_share_tokens is admin-RLS-only). selectInChunks is MANDATORY.
  const visibleIds = Array.from(new Set(records.map((r) => r.id)))
  let liveShareIds = new Set<string>()
  if (visibleIds.length > 0) {
    const admin = createAdminClient()
    const nowIso = new Date(getRequestNow()).toISOString()
    const liveTok = await selectInChunks<{ resource_id: string }>(visibleIds, (chunk) =>
      (admin as any)
        .from('inspection_share_tokens')
        .select('resource_id')
        .eq('resource_kind', 'det')
        .in('resource_id', chunk)
        .is('revoked_at', null)
        .gt('expires_at', nowIso),
    )
    liveShareIds = new Set(liveTok.map((t) => t.resource_id))
  }

  return (
    <DetInspectionDashboard
      records={records}
      isElevated={isElevated}
      detachmentOptions={detachmentOptions}
      isAdmin={isAdmin}
      currentUserId={userId}
      liveShareIds={liveShareIds}
      softDelete={softDeleteInspectionsDet}
      trashTab="inspection_det"
      auditResource="sa_inspection_det"
      viewHrefBase="/dashboard/reports/securityassistant/inspection/det"
      nowMs={getRequestNow()}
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
