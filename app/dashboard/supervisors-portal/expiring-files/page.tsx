// app/dashboard/supervisors-portal/expiring-files/page.tsx
import { Suspense } from 'react'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { Skeleton } from '@/components/ui/skeleton'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import {
  getDoc201TypeMap, getDoc201EventTypeMap, getDoc201Records, getDoc201RenewedEvents, getDoc201Freshness, getDoc201PendingSubmissions,
  doc201WindowStartIso,
} from '@/lib/doc201/read'
import { DOC201_EXPIRING_WINDOW_DAYS } from '@/lib/doc201/expiry'
import { buildGuardDocRows, buildRenewedRows, buildPendingRows, lescRecords, type Doc201Guard } from '@/lib/doc201/portal-rows'
import { pendingKey } from '@/lib/doc201/renewal'
import ExpiringFilesView, { type Doc201Tab } from './ExpiringFilesView'
import SupervisorLicencesView from './licences/SupervisorLicencesView'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAuthUser } from '@/lib/auth'
import { loadCopyStatusForGuards } from '@/lib/doc201/copy-status'
import { groupCopyRows } from '@/lib/doc201/copy-view'

export const metadata = { title: 'Expiring Files' }


export const dynamic = 'force-dynamic'

type SP = {
  det?: string
  dets?: string
  sup?: string
  view?: string
  client?: string
  tab?: string
  guard?: string
  // The Licences view (tab=licences) reads these through parseLicenceListParams; the grid tabs ignore them.
  window?: string
  month?: string
  from?: string
  pending?: string
  detachment?: string
  q?: string
  sort?: string
  page?: string
  per_page?: string
}

export default async function ExpiringFiles201Page({
  searchParams,
}: {
  searchParams: Promise<SP>
}) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()
  const scope = resolveRosterScope(params, access)
  if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />

  // Licences is its own server-read list (doc201_licence_due_rows, scoped to the roster scope), not a tab of the client grid view.
  if (params.tab === 'licences') {
    return (
      <Suspense fallback={<GridSkeleton />}>
        <SupervisorLicencesView sp={params} today={getRequestTodayPHT()} />
      </Suspense>
    )
  }

  return (
    <Suspense fallback={<GridSkeleton />}>
      <Content
        scopeIds={scope.scopeIds}
        combinedMode={scope.combinedMode}
        effectiveIsAdmin={scope.effectiveIsAdmin}
        params={params}
      />
    </Suspense>
  )
}

async function Content({
  scopeIds, combinedMode, effectiveIsAdmin, params,
}: {
  scopeIds: string[]
  combinedMode: boolean
  effectiveIsAdmin: boolean
  params: SP
}) {
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // "Newly renewed" window = last 30 days; PHT-day-anchored (invariant #5).
  const sinceIso = doc201WindowStartIso(DOC201_EXPIRING_WINDOW_DAYS)
  // Recently-rejected renewal submissions show for the same 30-day window (so
  // the supervisor sees why, then it ages out of the Pending tab).
  const rejectedSinceIso = doc201WindowStartIso(DOC201_EXPIRING_WINDOW_DAYS)

  const [empRows, typeMap, eventTypeMap, freshness] = await Promise.all([
    // Guards in scope — read-time terminal exclusion (spec PR2 addendum §2).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    selectInChunks<any>(
      scopeIds,
      (chunk) =>
        (supabase as any)
          .from('employees')
          .select('id, full_name, guard_code, position, employee_type, detachment_id, license_expiry_date, detachments!detachment_id(name)')
          .in('detachment_id', chunk)
          .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
    ),
    getDoc201TypeMap(supabase),
    // Newly Renewed events include Security License (import / hand edits); records stay on the seven-type map.
    getDoc201EventTypeMap(supabase),
    // Per-type, not a single "last import" date: an export that drops an
    // optional column leaves that type's dates as of an OLDER file, and the
    // supervisor chasing an APE renewal needs to know which. See lib/doc201/freshness.
    // Service role (the read rules of the import batches name the admin tier): the gate and scope above are the only gate.
    getDoc201Freshness(createAdminClient()),
  ])
  const guards: Doc201Guard[] = empRows.map((e: any) => ({
    id: e.id,
    fullName: e.full_name ?? '(unnamed)',
    guardCode: e.guard_code ?? null,
    position: e.position ?? null,
    employeeType: e.employee_type ?? null,
    detachmentId: e.detachment_id,
    detachmentName: e.detachments?.name ?? null,
  }))
  const guardIds = guards.map((g) => g.id)

  const [records, renewedEvents, pendingSubs] = await Promise.all([
    getDoc201Records(supabase, guardIds, typeMap),
    getDoc201RenewedEvents(supabase, guardIds, eventTypeMap, sinceIso),
    getDoc201PendingSubmissions(supabase, guardIds, rejectedSinceIso),
  ])

  // LESC joins the GRIDS only (spec addendum #7-#6). `records` has no other
  // consumer in this file (buildRenewedRows takes `renewedEvents`, not
  // `records`), so only the grid-feeding array below gains the lesc rows.
  const withLesc = [
    ...records,
    ...lescRecords(empRows.map((e: any) => ({ id: e.id, licenseExpiryDate: e.license_expiry_date ?? null }))),
  ]
  // Only LIVE pending submissions flag a cell — rejected ones must not hide a
  // guard's expired/expiring doc from the chase buckets (it still needs a
  // fresh renewal).
  const pendingOnly = pendingSubs.filter((s) => s.status === 'pending')
  const pendingSet = new Set(pendingOnly.map((s) => pendingKey(s.employeeId, s.docKey)))
  const { expired, expiring } = buildGuardDocRows(guards, withLesc, today, pendingSet)
  const renewedRows = buildRenewedRows(guards, renewedEvents)
  // buildPendingRows gets ALL fetched submissions (pending + recent rejected)
  // so the tab can show the rejection reason too.
  const pendingRows = buildPendingRows(guards, pendingSubs)

  // Hard / soft copy badges for EVERY guard in the coverage, not just the ones on a list: the Newly Renewed tab shows a guard whose
  // current document is on none of the three lists. A failed read hides the badges; it never invents "missing". The loader chunks the ids.
  let copyByCell: Record<string, import('@/lib/doc201/copy-badges').CopyStatusRow[]> = {}
  try {
    copyByCell = groupCopyRows(await loadCopyStatusForGuards(supabase, guardIds, today))
  } catch {
    copyByCell = {}
  }
  const viewer = await getAuthUser()

  const initialTab: Doc201Tab =
    params.tab === 'expired' || params.tab === 'renewed' || params.tab === 'pending' ? params.tab : 'expiring'

  // The chase-list PDF route is per-detachment (?det=<uuid>) — a supervisor
  // viewing several sites combined (multi-detachment or "all my sites") has no
  // single correct target, so the print button only ever appears when the
  // scope resolves to exactly one detachment.
  const chaseListDetachmentId = scopeIds.length === 1 ? scopeIds[0] : null

  // Carry the scope back to Roster (same params the nav would).
  const rosterHref = portalScopeHref(`${PORTAL_BASE}/roster`, params)

  return (
    <ExpiringFilesView
      expiredRows={expired}
      expiringRows={expiring}
      renewedRows={renewedRows}
      pendingRows={pendingRows}
      pendingKeys={[...pendingSet]}
      copyByCell={copyByCell}
      viewerUserId={viewer?.id ?? null}
      canSubmit={true}
      freshness={freshness}
      today={today}
      isAdmin={effectiveIsAdmin}
      initialTab={initialTab}
      highlightGuardId={params.guard ?? null}
      showDetachment={combinedMode}
      rosterHref={rosterHref}
      chaseListDetachmentId={chaseListDetachmentId}
    />
  )
}

function GridSkeleton() {
  return (
    <div className="p-4 md:p-6 space-y-4 max-w-6xl mx-auto">
      <Skeleton className="h-6 w-40" />
      <div className="flex gap-2">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-9 w-36 rounded-full" />
        ))}
      </div>
      {Array.from({ length: 6 }).map((_, i) => (
        <Skeleton key={i} className="h-16 rounded-lg" />
      ))}
    </div>
  )
}
