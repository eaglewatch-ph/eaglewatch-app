import { unstable_rethrow } from 'next/navigation'
import { loadReclassificationHistory } from '@/lib/employees/reclassification-history'
import type { ReclassifyDirectionFilter } from '@/lib/employees/reclassify-pure'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PromotionsFilterBar from './PromotionsFilterBar'
import { PromotionsDirectionLinks } from './PromotionsLinks'
import PromotionsTable from './PromotionsTable'
import TabPager from './TabPager'

export default async function PromotionsTab({
  page,
  direction,
  from,
  to,
  q,
}: {
  page: number
  direction?: ReclassifyDirectionFilter
  from?: string
  to?: string
  q?: string
}) {
  const history = await loadReclassificationHistory({ page, direction, from, to, q }).catch((e: unknown) => {
    unstable_rethrow(e)
    console.error('[supervisors] could not read the promotions history', { error: e })
    return null
  })
  if (!history) {
    return (
      <div className="space-y-3">
        <PromotionsFilterBar />
        <LoadFailedAlert what="the promotions history" />
      </div>
    )
  }
  const { rows, total, pageSize, page: shownPage } = history
  const pages = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className="space-y-3">
      <PromotionsFilterBar />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PromotionsDirectionLinks direction={direction} />
        <ExportCsvButton
          exportPath="/dashboard/admin/human-resources/supervisors/export-promotions"
          label="Export CSV"
        />
      </div>
      <p className="text-sm text-muted-foreground">
        {total.toLocaleString('en-PH')} {total === 1 ? 'change' : 'changes'}
      </p>
      <PromotionsTable rows={rows} page={shownPage} hasFilters={Boolean(direction || from || to || q?.trim())} />
      <TabPager view="promotions" page={shownPage} pages={pages} />
    </div>
  )
}
