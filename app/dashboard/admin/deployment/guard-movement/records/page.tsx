import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canEditSection, canActOnAutoFiledResignation } from '@/lib/admin-rbac/access'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import { RecordsNewItemsBanner } from '@/components/movements/records/RecordsNewItemsBanner'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import RecordsFilterBar from '@/components/movements/records/RecordsFilterBar'
import RecordsTable from '@/components/movements/records/RecordsTable'
import RecordsLoadFailed from '@/components/movements/records/RecordsLoadFailed'
import NewMovementButton from '../tracker/NewMovementButton'
import PaginationFooter from '@/components/movements/records/PaginationFooter'
import { parseMovementRecordsParams, MOVEMENT_PAGE_SIZE_OPTIONS } from '@/lib/movements/records-params'
import { loadMovementRecords } from '@/lib/movements/records-query'
// Shared full-taxonomy status options (see status-options.ts for the
// derivation rationale). The portal-only synthetic 'out' status is
// intentionally NOT part of the shared list — the portal's MovementsSection
// appends it locally (Task 9).
import { MOVEMENT_STATUS_OPTIONS } from '@/components/movements/records/status-options'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Guard Movement · Records' }


export const dynamic = 'force-dynamic'

interface SearchParams {
  [key: string]: string | undefined
}

async function loadNewMovementDetachments(): Promise<{ id: string; name: string }[] | null> {
  const supabase = await createClient()
  const { data, error } = await supabase.from('detachments').select('id, name').neq('status', 'terminated').order('name')
  if (error) {
    console.error('[records] detachments read failed', { code: error.code })
    return null
  }
  return (data ?? []) as { id: string; name: string }[]
}

export default async function RecordsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  const params = await searchParams
  const access = await getAdminAccess()
  const isSuperAdmin = access?.isSuperAdmin ?? false
  const canEdit = canEditSection(access, 'deployment')

  const parsed = parseMovementRecordsParams(params)

  // Editors get "+ New movement" beside the heading; its detachment list is read only for them, and a failed read
  // hides the button (an empty picker scope is worse than no button).
  const [{ rows, total, error: loadError }, detachments] = await Promise.all([
    loadMovementRecords({ params: parsed }),
    canEdit ? loadNewMovementDetachments() : Promise.resolve(null),
  ])

  const from = (parsed.page - 1) * parsed.pageSize
  const totalPages = Math.max(1, Math.ceil(total / parsed.pageSize))

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <GuardMovementTabBarLive today={getRequestTodayPHT()} />
      <RecordsNewItemsBanner />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl md:text-2xl font-semibold text-gray-900">Guard Movement · Records</h1>
          <p className="text-sm text-gray-500">
            {loadError ? 'Records could not be loaded' : `${total.toLocaleString()} record${total === 1 ? '' : 's'} found`}
          </p>
        </div>
        {detachments && <NewMovementButton detachments={detachments} />}
      </div>

      <RecordsFilterBar
        movementTypes={Object.entries(MOVEMENT_LABEL)}
        statusOptions={MOVEMENT_STATUS_OPTIONS}
        initial={{
          q: parsed.q,
          det: parsed.det,
          type: parsed.type,
          status: parsed.status,
          startDate: parsed.startDate,
          endDate: parsed.endDate,
          trainingGap: parsed.trainingGap,
        }}
      />

      {loadError ? (
        <RecordsLoadFailed message={loadError} />
      ) : (
        <>
          <RecordsTable rows={rows} currentSort={parsed.sort} isSuperAdmin={isSuperAdmin} canEdit={canEdit} canActOnAutoFiledResignation={canActOnAutoFiledResignation(access)} today={getRequestTodayPHT()} />

          <PaginationFooter
            page={parsed.page}
            pageSize={parsed.pageSize}
            totalPages={totalPages}
            total={total}
            from={from}
            rawParams={params}
            basePath="/dashboard/admin/deployment/guard-movement/records"
            pageSizeOptions={MOVEMENT_PAGE_SIZE_OPTIONS}
          />
        </>
      )}
    </div>
  )
}
