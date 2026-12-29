import { Suspense } from 'react'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import ManhoursDeviationView from '@/components/reports/ManhoursDeviationView'
import { Skeleton } from '@/components/ui/skeleton'
import { computeDeviationBlocks } from '@/lib/deviations/compute-blocks'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Manhour Deviation' }


export const dynamic = 'force-dynamic'

type SP = {
  det?: string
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

  const detId   = params.det ?? null
  const supId   = (access.isAdmin ? params.sup : null) ?? null
  const viewingAsOfficerId = access.isAdmin && params.view && params.view !== 'supervisor' ? params.view : null

  let targetDetIds: string[]
  if (detId) {
    if (!access.detachmentIds.includes(detId)) {
      return <EmptyState title="Access denied" body="You don't have access to this detachment." />
    }
    targetDetIds = [detId]
  } else if (supId) {
    const supEntry = access.supervisors?.find((s) => s.id === supId)
    targetDetIds = (supEntry?.detachmentIds ?? []).filter((id) => access.detachmentIds.includes(id))
    if (!targetDetIds.length) return <EmptyState title="No detachments found" body="This supervisor has no assigned detachments." />
  } else if (viewingAsOfficerId) {
    const officer = access.supervisors?.find((s) => s.id === viewingAsOfficerId)
    let ofDets = (officer?.detachmentIds ?? []).filter((id) => access.detachmentIds.includes(id))
    if (params.client) {
      const clientSet = new Set(access.detachments.filter((d) => d.clientId === params.client).map((d) => d.id))
      ofDets = ofDets.filter((id) => clientSet.has(id))
    }
    if (!ofDets.length) return <EmptyState title="No detachments found" body="This officer has no detachments under the selected client." />
    targetDetIds = ofDets
  } else if (!access.isAdmin && access.isSupervisor && access.detachmentIds.length > 0) {
    targetDetIds = access.detachmentIds
  } else {
    return <EmptyState title="Pick a detachment" body={access.isAdmin ? 'Choose a supervisor or detachment from the header.' : 'Choose one of your assigned detachments from the header.'} />
  }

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
  const { blocks, periods, periodStart, periodEnd, countedThrough, shiftsStillOpen, closedStoresWithIdofHours, allDetachments, saBucketsError } =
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
      shiftsStillOpen={shiftsStillOpen}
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
