import { Suspense } from 'react'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import ManhoursDeviationView from '@/components/reports/ManhoursDeviationView'
import { Skeleton } from '@/components/ui/skeleton'
import { computeDeviationBlocks } from '@/lib/deviations/compute-blocks'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Manhour Deviation' }


export const dynamic = 'force-dynamic'

type SP = {
  det?: string
  dets?: string
  sup?: string
  view?: string
  client?: string
  periodStart?: string
  periodEnd?: string
  shift?: string
}

export default async function SupervisorManhoursDeviationPage({
  searchParams,
}: {
  searchParams: Promise<SP>
}) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()

  // One scope rule for every portal tab (det > sup > view > own sites / dets, narrowed by client).
  const scope = resolveRosterScope(params, access)
  if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />
  const targetDetIds = scope.scopeIds

  return (
    <Suspense fallback={<DeviationSkeleton />}>
      <DeviationContent
        targetDetIds={targetDetIds}
        params={params}
        isAdmin={access.isAdmin}
      />
    </Suspense>
  )
}

async function DeviationContent({
  targetDetIds, params, isAdmin,
}: {
  targetDetIds: string[]
  params: SP
  isAdmin: boolean
}) {
  const supabase = await createClient()
  const { blocks, periods, periodStart, periodEnd, countedThrough, closedStoresWithIdofHours, allDetachments, saBucketsError } =
    await computeDeviationBlocks(supabase, targetDetIds, {
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
    })

  // Mixed form — this page admits supervisors, who hold no classifications
  // at all, alongside admins. getAdminAccess() works for any session (it's
  // not itself a gate); the null-check just satisfies TS since it returns
  // null only pre-auth, which requireSupervisorOrAdminPage() already ruled
  // out above.
  const sectionAccess = await getAdminAccess()
  const canEditMasterLists = sectionAccess ? (!sectionAccess.isAdmin || canEditSection(sectionAccess, 'master-lists')) : false

  return (
    <ManhoursDeviationView
      blocks={blocks}
      periods={periods}
      periodStart={periodStart}
      periodEnd={periodEnd}
      countedThrough={countedThrough}
      closedStoresWithIdofHours={closedStoresWithIdofHours}
      detFilter={params.det ?? ''}
      shiftFilter={params.shift ?? ''}
      allDetachments={allDetachments}
      saBucketsError={saBucketsError}
      isAdmin={isAdmin}
      canOpenClients={isAdmin && canViewSection(sectionAccess, 'clients')}
      canEditTimes={canEditMasterLists}
      today={getRequestTodayPHT()}
    />
  )
}

function DeviationSkeleton() {
  return (
    <div className="p-6 space-y-5">
      <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 flex gap-3 flex-wrap">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-9 flex-1 min-w-[140px] rounded-md" />
        ))}
      </div>
      {Array.from({ length: 3 }).map((_, blk) => (
        <div key={blk} className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
          <Skeleton className="h-5 w-56" />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-16 rounded-lg" />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
