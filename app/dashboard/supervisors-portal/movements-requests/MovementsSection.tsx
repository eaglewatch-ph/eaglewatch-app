// app/dashboard/supervisors-portal/movements-requests/MovementsSection.tsx
//
// Task 9 — async Server Component rendering the Movements records table for
// the portal Movements & Requests page. Mirrors the admin Records page
// (app/dashboard/admin/deployment/guard-movement/records/page.tsx) but
// `mv_`-prefixed and scoped to the caller's `scopeIds`.
//
// NOTE: RecordsTable has no `showDetachment` prop — unlike the Requests
// table, the movements Records table always renders the DETACHMENT column
// (same as the admin page); there's nothing here for combinedMode to toggle,
// so this component intentionally does NOT take a showDetachment prop.

import { parseMovementRecordsParams, MOVEMENT_PAGE_SIZE_OPTIONS } from '@/lib/movements/records-params'
import { loadMovementRecords } from '@/lib/movements/records-query'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { MOVEMENT_STATUS_OPTIONS } from '@/components/movements/records/status-options'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import RecordsFilterBar from '@/components/movements/records/RecordsFilterBar'
import RecordsTable from '@/components/movements/records/RecordsTable'
import RecordsLoadFailed from '@/components/movements/records/RecordsLoadFailed'
import PaginationFooter from '@/components/movements/records/PaginationFooter'
import { RecordsNewItemsBanner } from '@/components/movements/records/RecordsNewItemsBanner'
import SectionExportMenu from './SectionExportMenu'
import type { RosterScopeParams } from '@/lib/supervisors-portal/scope'

// Shared full-taxonomy options (the same list the admin Records page renders)
// plus the portal-only synthetic 'out' status.
const PORTAL_STATUS_OPTIONS: [string, string][] = [
  ...MOVEMENT_STATUS_OPTIONS,
  ['out', 'Currently Out'],
]

export default async function MovementsSection({
  rawParams,
  scopeIds,
  basePath,
  viewerIsAdmin,
  scopeParams,
}: {
  rawParams: Record<string, string | undefined>
  scopeIds: string[]
  basePath: string
  viewerIsAdmin: boolean
  scopeParams: RosterScopeParams
}) {
  const parsed = parseMovementRecordsParams(rawParams, 'mv_', 25)
  // Admin RBAC derivation lives HERE (not in page.tsx) so the page shell can
  // stream immediately without awaiting getAdminAccess. Cheap: React-cache()'d
  // per request, and it runs in parallel with the row load. Only an admin
  // viewing the tab directly keeps edit capabilities — view-as-officer
  // arrives with viewerIsAdmin=false and gets the read-only experience.
  const [{ rows, total, error: loadError }, adminAccess] = await Promise.all([
    loadMovementRecords({ params: parsed, scopeIds }),
    viewerIsAdmin ? getAdminAccess() : Promise.resolve(null),
  ])
  const canEdit = adminAccess ? canEditSection(adminAccess, 'deployment') : false
  const isSuperAdmin = adminAccess?.isSuperAdmin ?? false

  const from = (parsed.page - 1) * parsed.pageSize
  const totalPages = Math.max(1, Math.ceil(total / parsed.pageSize))

  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Guard Movements</h2>
          <p className="text-sm text-gray-500">
            {loadError ? 'Records could not be loaded' : `${total.toLocaleString()} record${total === 1 ? '' : 's'}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <RecordsNewItemsBanner channelName="portal-mr-movements-new-items" detachmentIds={scopeIds} />
          <SectionExportMenu
            kind="movements"
            scopeParams={scopeParams}
            filters={{
              q: parsed.q,
              type: parsed.type,
              status: parsed.status,
              startDate: parsed.startDate,
              endDate: parsed.endDate,
              trainingGap: parsed.trainingGap ? '1' : '',
            }}
          />
        </div>
      </div>

      <RecordsFilterBar
        paramPrefix="mv_"
        showDetachment={false}
        movementTypes={Object.entries(MOVEMENT_LABEL)}
        statusOptions={PORTAL_STATUS_OPTIONS}
        initial={{
          q: parsed.q,
          det: parsed.det,
          type: parsed.type,
          status: parsed.status,
          startDate: parsed.startDate,
          endDate: parsed.endDate,
        }}
      />

      {loadError ? (
        <RecordsLoadFailed message={loadError} />
      ) : (
        <>
          <RecordsTable
            rows={rows}
            currentSort={parsed.sort}
            isSuperAdmin={isSuperAdmin}
            canEdit={canEdit}
            paramPrefix="mv_"
            viewStorageKey="smr:view:movements"
            colsStorageKey="smr:cols:movements"
            viewerIsAdmin={viewerIsAdmin}
            guardProfileBase={viewerIsAdmin ? '/dashboard/admin/human-resources/employees' : '/dashboard/supervisors-portal/guards'}
            today={getRequestTodayPHT()}
          />

          {total === 0 && (
            <p className="text-xs text-gray-400 text-center">File a movement from the toolbar above.</p>
          )}

          <PaginationFooter
            page={parsed.page}
            pageSize={parsed.pageSize}
            totalPages={totalPages}
            total={total}
            from={from}
            rawParams={rawParams}
            basePath={basePath}
            paramPrefix="mv_"
            pageSizeOptions={MOVEMENT_PAGE_SIZE_OPTIONS}
          />
        </>
      )}
    </section>
  )
}
