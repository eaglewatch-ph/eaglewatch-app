import { Suspense } from 'react'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'
import DetInspectionDashboard, { type DetRow } from '@/components/reports/inspection/DetInspectionDashboard'
import { softDeleteInspectionsPsDet } from '@/app/dashboard/admin/reports-trash/actions'
import { Skeleton } from '@/components/ui/skeleton'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'
import DraftResumePill from '@/components/forms/DraftResumePill'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'
import { canOpenSoundoffInspection, INSPECTION_DETAIL_BASE, INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import { detachmentFilterOptions, scopePsDetInspections } from '@/lib/soundoff/ps-det-inspections'
import {
  PS_DET_PAUSED_HINT,
  PS_DET_PAUSED_MESSAGE,
  isNewInspectionPaused,
  loadOperationalPsDetachments,
} from '@/lib/soundoff/ps-det-sites'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'Sound-off & Inspection — Planet Sports Detachments' }


export default async function PSInspectionDetListPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Started before the profile read so the two run in parallel. It never
  // rejects (supabase-js returns { error }, and the helper reports it as
  // `error: true`), so an unawaited promise on the redirect path below cannot
  // become an unhandled rejection. Nothing renders until the role gate passes.
  const operationalPromise = loadOperationalPsDetachments(supabase)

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

  // The new-inspection form's picker lists exactly these sites. With none
  // operational (prod, 2026-10-06) "+ New Inspection" would open a form that
  // can never be submitted, so it is paused with an explanation instead.
  // The same read feeds the list's site filter below (one query, not two).
  const operational = await operationalPromise
  const newPaused = isNewInspectionPaused(operational)

  return (
    <div className={WIDE_PAGE_NOPAD}>
      <SoundoffInspectionHeader />
      <div className="p-4 sm:p-6 space-y-6">
        <Link
          href={INSPECTION_LIST_PATH.planet_sports}
          className={`inline-flex items-center text-sm text-gray-500 hover:text-blue-700 ${TAP_ALWAYS}`}
        >
          ← Planet Sports Inspection
        </Link>

        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Inspection — Detachment (Planet Sports)</h2>
            <p className="text-sm text-gray-500 mt-0.5">
              {isElevated ? 'All submissions.' : 'Your submissions.'}
              {' '}Detachment-type stores under the Planet Sports client (PS, Foot Locker, Converse, etc.).
            </p>
          </div>
          {newPaused ? (
            // Not a link: there is nothing to open. Same box as the live button,
            // muted; the reason is the visible paragraph below (title is a bonus).
            // role="link" + aria-disabled is the repo's disabled-link pattern
            // (components/ui/breadcrumb.tsx): without a role, aria-disabled on a
            // span is ignored by assistive tech.
            <span
              role="link"
              aria-disabled="true"
              aria-describedby="ps-det-new-paused"
              title={PS_DET_PAUSED_MESSAGE}
              className={`inline-flex items-center bg-gray-200 text-gray-500 rounded-lg px-4 py-2 text-sm font-medium cursor-not-allowed select-none ${TAP_ALWAYS}`}
            >
              + New Inspection
            </span>
          ) : (
            <Link
              href={`${INSPECTION_DETAIL_BASE.planet_sports_det}/new`}
              className={`inline-flex items-center bg-blue-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-blue-700 transition-colors ${TAP_ALWAYS}`}
            >
              + New Inspection
            </Link>
          )}
        </div>

        {newPaused ? (
          <p
            id="ps-det-new-paused"
            className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
          >
            <strong>{PS_DET_PAUSED_MESSAGE}</strong> {PS_DET_PAUSED_HINT}
          </p>
        ) : (
          <DraftResumePill formId="sa-inspection-det-ps" userId={user.id} resumeHref={`${INSPECTION_DETAIL_BASE.planet_sports_det}/new`} />
        )}

        <Suspense fallback={<DashboardSkeleton />}>
          <DashboardSection userId={user.id} isElevated={isElevated} isAdmin={isAdmin} operationalOptions={operational.options} />
        </Suspense>
      </div>
    </div>
  )
}

async function DashboardSection({ userId, isElevated, isAdmin, operationalOptions }: { userId: string; isElevated: boolean; isAdmin: boolean; operationalOptions: { id: string; name: string }[] }) {
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base = (supabase as any)
    .from('sa_inspections_planet_sports_det')
    .select('id, submitted_at, inspected_at, visit_date, end_date, time_in, time_out, submitted_by, total_violations, review_status, reviewer_notes, detachment_id, sa_id, detachments(name), security_assistants:employees!sa_id(full_name)')
    .order('inspected_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(500)
  // Every row the viewer may see — NOT only rows at currently-operational
  // sites (that filter hid all 10 prod rows). Same scoping as the Planet Sports
  // tab's count.
  const { data } = await scopePsDetInspections(base, { userId, isElevated })
  const records = (data ?? []) as DetRow[]
  // The dropdown unions the operational sites with the sites the rows are at —
  // operational alone is empty on prod, so the rows could not be filtered.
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
        .eq('resource_kind', 'ps_det')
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
      softDelete={softDeleteInspectionsPsDet}
      trashTab="inspection_ps_det"
      auditResource="sa_inspection_ps_det"
      viewHrefBase={INSPECTION_DETAIL_BASE.planet_sports_det}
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
