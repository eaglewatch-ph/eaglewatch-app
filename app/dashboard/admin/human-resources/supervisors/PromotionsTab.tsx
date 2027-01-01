import { unstable_rethrow } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { loadSupervisorChanges } from '@/lib/employees/supervisor-changes'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PromotionsFilterBar from './PromotionsFilterBar'
import { PromotionsKindLinks } from './PromotionsLinks'
import PromotionsTable from './PromotionsTable'
import TabPager from './TabPager'
import { CHANGES_RECORDED_FROM, filterChanges, needsReason, type ChangeFilter } from './changes-list'

const PAGE_SIZE = 50

/** The caller has gated the page on viewing Human Resources; `canEdit` = may add a missing reason. */
export default async function PromotionsTab({
  page,
  kind,
  from,
  to,
  q,
  canEdit = false,
}: {
  page: number
  kind?: ChangeFilter
  from?: string
  to?: string
  q?: string
  canEdit?: boolean
}) {
  const changes = await loadSupervisorChanges(await createClient()).catch((e: unknown) => {
    unstable_rethrow(e)
    console.error('[supervisors] could not read the promotions and changes', { error: e })
    return null
  })
  if (!changes) {
    return (
      <div className="space-y-3">
        <PromotionsFilterBar />
        <LoadFailedAlert what="the promotions and changes" />
      </div>
    )
  }
  const shown = filterChanges(changes, { kind, from, to, q })
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE))
  // A page past the end of the list shows the last one that exists.
  const shownPage = Math.min(Math.max(1, Math.floor(page)), pages)

  return (
    <div className="space-y-3">
      <p className="rounded-lg border bg-muted/50 px-3 py-2 text-sm">
        Detachment and position changes are recorded from <PhtDate ymd={CHANGES_RECORDED_FROM} />. Older ones were never saved by the app.
      </p>
      <PromotionsKindLinks kind={kind} noReason={changes.filter(needsReason).length} />
      <PromotionsFilterBar />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {shown.length.toLocaleString('en-PH')} {shown.length === 1 ? 'change' : 'changes'}
        </p>
        <ExportCsvButton
          exportPath="/dashboard/admin/human-resources/supervisors/export-promotions"
          label="Export CSV"
        />
      </div>
      <PromotionsTable
        rows={shown.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE)}
        page={shownPage}
        hasFilters={Boolean(kind || from || to || q?.trim())}
        canAddReason={canEdit}
      />
      <TabPager view="promotions" page={shownPage} pages={pages} />
    </div>
  )
}
