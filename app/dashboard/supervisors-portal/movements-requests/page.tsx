// app/dashboard/supervisors-portal/movements-requests/page.tsx
//
// Task 9 — the Movements & Requests portal page. Integration point that
// wires Tasks 1-8: shared det/dets/sup/view/client scope resolution
// (lib/supervisors-portal/scope.ts), the header summary band (HeaderBand,
// Task 8), and two independent `mv_`/`rq_`-prefixed records tables
// (Movements Task 5, Requests Task 6) sharing this one URL.

import { Suspense } from 'react'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canFileRosterMovements } from '@/lib/supervisors-portal/can-file-roster-movements'
import { resolveRosterScope, type RosterScopeParams } from '@/lib/supervisors-portal/scope'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import HeaderBand, { HeaderBandSkeleton } from './HeaderBand'
import MovementsSection from './MovementsSection'
import RequestsSection from './RequestsSection'
import Toolbar from './Toolbar'

export const metadata = { title: 'Movements & Requests' }


export const dynamic = 'force-dynamic'

export default async function MovementsRequestsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()

  // Supervisor with zero assigned detachments → amber misconfiguration
  // callout (copy/classes carried over from the retired roster
  // GuardRequestsBlock's empty-detachments state).
  if (!access.isAdmin && access.isSupervisor && access.detachmentIds.length === 0) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-12">
        <div className="py-6 px-4 rounded-md bg-amber-50 border border-amber-200">
          <p className="text-sm font-medium text-amber-900">No detachments assigned</p>
          <p className="text-xs text-amber-700 mt-1">
            You don&apos;t have any detachments assigned to your account, so
            Movements &amp; Requests won&apos;t show until an admin links you
            to one in Headquarters → Deployment.
          </p>
        </div>
      </div>
    )
  }

  const scope = resolveRosterScope(params, access)
  if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />
  const { scopeIds, combinedMode, effectiveIsAdmin, supervisorName } = scope

  // Admin viewing the tab directly keeps admin capabilities (spec table);
  // view-as-officer forces the supervisor experience (effectiveIsAdmin=false).
  // The canEdit / isSuperAdmin derivation itself lives inside MovementsSection
  // (parallel with its row load, behind its Suspense boundary), and the toolbar's
  // canFileMovements inside GatedToolbar below, so this shell streams without
  // awaiting getAdminAccess.

  const basePath = '/dashboard/supervisors-portal/movements-requests'
  const reqId = params.req ?? null
  const scopeParams: RosterScopeParams = {
    det: params.det,
    dets: params.dets,
    sup: params.sup,
    view: params.view,
    client: params.client,
  }

  // Detachments in scope, for the Toolbar's quick-file detachment picker
  // default-label resolution (same purpose as roster/page.tsx's
  // `detachmentOptions`).
  const toolbarDetachments = access.detachments
    .filter((d) => scopeIds.includes(d.id))
    .map((d) => ({ id: d.id, name: d.name }))

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900">Movements &amp; Requests</h1>
          {supervisorName && (
            <p className="mt-1 text-sm font-medium uppercase tracking-wider text-blue-700">{supervisorName}</p>
          )}
        </div>
        {/* canFileMovements needs getAdminAccess, so it resolves behind this Suspense boundary; the fallback holds
            the buttons' space rather than offering a toolbar that might be locked the wrong way. */}
        <Suspense fallback={<ToolbarSkeleton />}>
          <GatedToolbar realViewerIsAdmin={access.isAdmin} viewerIsAdmin={effectiveIsAdmin} scopeIds={scopeIds} detachments={toolbarDetachments} />
        </Suspense>
      </div>

      <Suspense fallback={<HeaderBandSkeleton />}>
        <HeaderBand scopeIds={scopeIds} rawParams={params} basePath={basePath} />
      </Suspense>

      <Suspense fallback={<SectionSkeleton title="Guard Movements" />}>
        <MovementsSection
          rawParams={params}
          scopeIds={scopeIds}
          basePath={basePath}
          viewerIsAdmin={effectiveIsAdmin}
          scopeParams={scopeParams}
        />
      </Suspense>

      <Suspense fallback={<SectionSkeleton title="Guard Requests" />}>
        <RequestsSection
          rawParams={params}
          scopeIds={scopeIds}
          basePath={basePath}
          viewerIsAdmin={effectiveIsAdmin}
          showDetachment={combinedMode}
          currentUserId={access.userId}
          reqId={reqId}
          scopeParams={scopeParams}
        />
      </Suspense>

      {/* NOTE (Task 6 outcome): do NOT mount GuardRequestHighlighter here —
          RequestsRecordsTable self-mounts it when highlightReqId is set. */}
    </div>
  )
}

/** Resolves the Toolbar's movement gate off the shell's critical path. Same gate as the roster page: an admin filing a
 *  movement applies it at once, so the server asks for Deployment edit. Keyed on the real viewer (realViewerIsAdmin =
 *  access.isAdmin), not the effective one: a ?view= preview is still gated as an admin. getAdminAccess is
 *  request-cached, so this adds no query. */
async function GatedToolbar({
  realViewerIsAdmin, viewerIsAdmin, scopeIds, detachments,
}: {
  realViewerIsAdmin: boolean
  viewerIsAdmin: boolean
  scopeIds: string[]
  detachments: { id: string; name: string }[]
}) {
  const canFileMovements = canFileRosterMovements(realViewerIsAdmin, realViewerIsAdmin ? await getAdminAccess() : null)
  return <Toolbar viewerIsAdmin={viewerIsAdmin} canFileMovements={canFileMovements} scopeIds={scopeIds} detachments={detachments} />
}

function ToolbarSkeleton() {
  return (
    <div className="flex flex-wrap items-center gap-2 animate-pulse" aria-hidden="true">
      <div className="h-9 w-44 rounded-md bg-gray-100" />
      <div className="h-9 w-40 rounded-md bg-gray-100" />
    </div>
  )
}

/** Pulse placeholder for each records section — Suspense fallback while its
 *  server query resolves. The real section title renders immediately so the
 *  user knows which table is loading. */
function SectionSkeleton({ title }: { title: string }) {
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 space-y-3 animate-pulse">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold text-gray-900">{title}</h2>
        <div className="h-8 w-24 rounded bg-gray-100" />
      </div>
      <div className="h-10 w-full rounded bg-gray-100" />
      <div className="h-24 w-full rounded bg-gray-100" />
      <div className="h-24 w-full rounded bg-gray-100" />
    </div>
  )
}
