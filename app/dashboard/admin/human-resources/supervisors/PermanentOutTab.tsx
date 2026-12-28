// Server component — record of permanent-out (Tier IV) supervisors / SAs.
// The reads and their rules live in lib/employees/permanent-out.ts, shared with the CSV export.
import { unstable_rethrow } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import PermanentOutFilterBar from './PermanentOutFilterBar'
import PermanentOutTable, { type PermanentOutTableRow } from './PermanentOutTable'
import TabPager from './TabPager'
import { formatAllowance } from '@/lib/allowance/format'
import {
  filterAndSortPermanentOut, formatPostRate, loadPermanentOut, pagePermanentOut, parsePermanentOutQuery, type PermanentOutRow,
} from '@/lib/employees/permanent-out'

function tableRow(e: PermanentOutRow): PermanentOutTableRow {
  return {
    id: e.id,
    name: e.fullName,
    code: e.guardCode,
    status: e.status,
    position: e.position,
    lastDetachmentId: e.lastDetachmentId,
    lastDetachmentName: e.lastDetachmentName,
    otherPosts: e.otherPosts.map((p, i) => ({ key: p.detachmentId ?? `deleted-store-${i}`, name: p.name, rate: formatPostRate(p) })),
    clientRate: e.clientRate ? formatAllowance(e.clientRate) : null,
    agencyRate: e.agencyRate ? formatAllowance(e.agencyRate) : null,
    dateOut: e.dateOut,
    dateOutFromHistory: e.dateOutSource === 'employment_history',
  }
}

export default async function PermanentOutTab({ page, q, status, sort }: {
  page: number
  q?: string
  status?: string
  sort?: string
}) {
  const query = parsePermanentOutQuery({ q, status, sort })
  let all: PermanentOutRow[]
  try {
    all = await loadPermanentOut(await createClient())
  } catch (error) {
    unstable_rethrow(error)
    console.error('[permanent-out] could not read the record', { error })
    return (
      <div className="mt-3">
        <PermanentOutFilterBar />
        <LoadFailedAlert what="the permanent-out record" />
      </div>
    )
  }
  const matched = filterAndSortPermanentOut(all, query)
  const { rows, pages, safePage } = pagePermanentOut(matched, page)

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-end justify-between gap-x-3">
        <PermanentOutFilterBar />
        <div className="mb-3">
          <ExportCsvButton exportPath="/dashboard/admin/human-resources/supervisors/export-permanent-out" />
        </div>
      </div>
      <p className="mb-2 text-sm text-muted-foreground">
        {matched.length.toLocaleString('en-PH')} {matched.length === 1 ? 'person' : 'people'}
      </p>
      <div className="space-y-3">
        <PermanentOutTable rows={rows.map(tableRow)} page={safePage} hasFilters={all.length > 0 && Boolean(query.q || query.status)} />
        <TabPager view="permanent_out" page={safePage} pages={pages} />
      </div>
    </div>
  )
}
