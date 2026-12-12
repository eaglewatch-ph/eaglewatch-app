// app/dashboard/supervisors-portal/movements-requests/RequestsSection.tsx
//
// Task 9 — async Server Component rendering the Guard Requests records table
// for the portal Movements & Requests page. `rq_`-prefixed sibling of
// MovementsSection.tsx. RequestsRecordsTable SELF-MOUNTS the `?req=`
// highlighter (via highlightReqId) — this section (and the page) must NOT
// mount GuardRequestHighlighter separately.

import { parseRequestRecordsParams, REQUEST_PAGE_SIZE_OPTIONS } from '@/lib/guard-requests/records-params'
import { loadRequestRecords } from '@/lib/guard-requests/records-query'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import RequestsFilterBar from '@/components/guard-requests/records/RequestsFilterBar'
import RequestsRecordsTable from '@/components/guard-requests/records/RequestsRecordsTable'
import { RequestsNewItemsBanner } from '@/components/guard-requests/records/RequestsNewItemsBanner'
import PaginationFooter from '@/components/movements/records/PaginationFooter'
import SectionExportMenu from './SectionExportMenu'
import type { RosterScopeParams } from '@/lib/supervisors-portal/scope'

const REQUEST_STATUS_OPTIONS: [string, string][] = [
  ['pending', 'Pending'],
  ['flagged', 'Flagged'],
  ['approved', 'Approved'],
  ['cancelled', 'Cancelled'],
]

export default async function RequestsSection({
  rawParams,
  scopeIds,
  basePath,
  viewerIsAdmin,
  showDetachment,
  currentUserId,
  reqId,
  scopeParams,
}: {
  rawParams: Record<string, string | undefined>
  scopeIds: string[]
  basePath: string
  viewerIsAdmin: boolean
  showDetachment: boolean
  currentUserId: string
  reqId: string | null
  scopeParams: RosterScopeParams
}) {
  const parsed = parseRequestRecordsParams(rawParams, 'rq_')
  const explicitPage = rawParams.rq_page != null
  const { rows, total, page, voteCounts } = await loadRequestRecords({
    params: parsed,
    scopeIds,
    reqId,
    explicitPage,
  })

  const from = (page - 1) * parsed.pageSize
  const totalPages = Math.max(1, Math.ceil(total / parsed.pageSize))

  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Guard Requests</h2>
          <p className="text-sm text-gray-500">
            {total.toLocaleString()} record{total === 1 ? '' : 's'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <RequestsNewItemsBanner detachmentIds={scopeIds} />
          {/* tab: 'all' — the portal's Requests table is a Records-style,
              all-time view (loadRequestRecords has no rolling-window cutoff),
              unlike the admin queue's default 30-day window. Omitting this
              would silently export fewer rows than the table shows. */}
          <SectionExportMenu
            kind="requests"
            scopeParams={scopeParams}
            filters={{
              q: parsed.q,
              type: parsed.type,
              status: parsed.status,
              startDate: parsed.startDate,
              endDate: parsed.endDate,
              tab: 'all',
            }}
          />
        </div>
      </div>

      <RequestsFilterBar
        paramPrefix="rq_"
        typeOptions={Object.entries(REQUEST_TYPE_LABEL)}
        statusOptions={REQUEST_STATUS_OPTIONS}
        initial={{
          q: parsed.q,
          type: parsed.type,
          status: parsed.status,
          startDate: parsed.startDate,
          endDate: parsed.endDate,
        }}
      />

      <RequestsRecordsTable
        rows={rows}
        voteCounts={voteCounts}
        startIndex={from}
        currentSort={parsed.sort}
        paramPrefix="rq_"
        viewerIsAdmin={viewerIsAdmin}
        currentUserId={currentUserId}
        showDetachment={showDetachment}
        guardProfileBase={viewerIsAdmin ? '/dashboard/admin/human-resources/employees' : '/dashboard/supervisors-portal/guards'}
        highlightReqId={reqId}
      />

      {total === 0 && (
        <p className="text-xs text-gray-400 text-center">File a request from the toolbar above.</p>
      )}

      <PaginationFooter
        page={page}
        pageSize={parsed.pageSize}
        totalPages={totalPages}
        total={total}
        from={from}
        rawParams={rawParams}
        basePath={basePath}
        paramPrefix="rq_"
        pageSizeOptions={REQUEST_PAGE_SIZE_OPTIONS}
      />
    </section>
  )
}
