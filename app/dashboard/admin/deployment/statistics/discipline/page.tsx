import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { loadStats, loadImportState } from '@/lib/deployment-stats/load'
import { StatsFilterBar } from '@/components/admin/deployment-stats/StatsFilterBar'
import { DisciplineTab } from '@/components/admin/deployment-stats/tabs/DisciplineTab'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { rollingLoadFrom, splitLeadIn } from '@/lib/deployment-stats/tab-charts'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Discipline' }

// The Discipline tab's five charts only ever read these 7 metric keys, and
// this tab has no KPI deltas — the load is scoped to [from, to] only (no
// prevFrom window like Overview needs for its trend tiles).
const DISCIPLINE_KEYS = [
  'resigned',
  'dismissed',
  'awol_notice',
  'awol_cases_open_by_seq',
  'suspension',
  'under_investigation',
  'warning',
]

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
    loadStats({ from: loadFrom, to: range.to, metricKeys: DISCIPLINE_KEYS }),
    loadImportState(loadFrom, range.to),
  ])
  const { rows, importState, leadIn } = splitLeadIn(loadedRows, loadedState, range.from)

  return (
    <>
      <StatsFilterBar range={range} />
      <div className="space-y-4">
        <DisciplineTab rows={rows} range={range} importState={importState} leadIn={leadIn} />
      </div>
    </>
  )
}
