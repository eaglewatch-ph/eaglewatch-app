import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { loadStats, loadImportState, loadDetachmentNames } from '@/lib/deployment-stats/load'
import { StatsFilterBar } from '@/components/admin/deployment-stats/StatsFilterBar'
import { MovementsTab } from '@/components/admin/deployment-stats/tabs/MovementsTab'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { buildLoansByDetachment, loanDetachmentIds, withoutLoanDetRows } from '@/lib/deployment-stats/loans-by-detachment'
import { rollingLoadFrom, splitLeadIn } from '@/lib/deployment-stats/tab-charts'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Movements' }

// The Movements tab's five charts only ever read these 5 metric keys, and
// this tab has no KPI deltas — the load is scoped to [from, to] only (no
// prevFrom window like Overview needs for its trend tiles).
const MOVEMENTS_KEYS = ['movement_in', 'movement_out', 'backout', 'loans_started', 'loans_returned']

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string; g?: string }>
}) {
  const params = await searchParams
  const range = resolveStatsRange(params, getRequestTodayPHT())
  // The flow charts draw a 7-day average, so load the six days before `from` too (never prevFrom — this tab has
  // no previous-period tiles) and hand them down apart, as plain data: the tab shapes only [from, to].
  const loadFrom = rollingLoadFrom(range.from)
  const [loadedRows, loadedState] = await Promise.all([
    loadStats({ from: loadFrom, to: range.to, metricKeys: MOVEMENTS_KEYS, includeLoanDetRows: true }),
    loadImportState(loadFrom, range.to),
  ])
  // The loan figures also carry one `det:<detachment>` row per borrowing detachment (#1906). loadStats drops them unless asked (this page
  // is the only one that asks): the card is built here, with the names resolved on the server, and the rows are stripped again below
  // before the client gets them (the charts only read `total`).
  const names = await loadDetachmentNames(loanDetachmentIds(loadedRows, range.from, range.to))
  const loansByDetachment = buildLoansByDetachment(loadedRows, names, range.from, range.to)
  const { rows, importState, leadIn } = splitLeadIn(withoutLoanDetRows(loadedRows), loadedState, range.from)

  return (
    <>
      <StatsFilterBar range={range} />
      <div className="space-y-4">
        <MovementsTab rows={rows} range={range} importState={importState} leadIn={leadIn} loansByDetachment={loansByDetachment} />
      </div>
    </>
  )
}
