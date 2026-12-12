import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { loadStats, loadStatCoverageSummary, loadImportState } from '@/lib/deployment-stats/load'
import { StatsFilterBar } from '@/components/admin/deployment-stats/StatsFilterBar'
import { OverviewTab } from '@/components/admin/deployment-stats/tabs/OverviewTab'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { overviewLoadFrom } from '@/lib/deployment-stats/tab-charts'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { reportMonthOptions } from '@/lib/deployment-stats/monthly-report'
import { reportDepartmentOptions } from '@/lib/deployment-stats/monthly-pdf-build'
import { Panel } from '@/components/ui/panel'
import { MonthlyReportButton } from '@/components/admin/deployment-stats/MonthlyReportButton'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Deployment Statistics' }

// The Overview tab's KPI strip + two charts only ever read these 9 metric
// keys — narrowing the load keeps the query small even though the window
// spans prevFrom→to (double the visible range, for the KPI deltas).
const OVERVIEW_KEYS = [
  'guard_balance',
  'movement_in',
  'movement_out',
  'temporary_out',
  'lacking_relievers_4_1',
  'lacking_relievers_6_1',
  'resigned',
  'dismissed',
  'awol_notice',
]

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string; g?: string }>
}) {
  const params = await searchParams
  const today = getRequestTodayPHT()
  const range = resolveStatsRange(params, today)
  // The monthly PDF route is admin-tier only (P10): a deployment-classified non-admin would download an empty report that looks real.
  const access = await getAdminAccess()
  const reportMonths = access?.isAdmin ? reportMonthOptions(today) : []

  // One parallel batch: loadFrom→to covers the visible [from,to] window, the prior window the KPI deltas
  // need (prevFrom … from − 1) and the six lead-in days of the 7-day average — slicing back down to any of
  // them is pure and happens client-side in OverviewTab. loadFrom is prevFrom, or six days before `from` for
  // a range shorter than six days; the previous-period totals still read only prevFrom … from − 1.
  const loadFrom = overviewLoadFrom(range)
  const [rows, coverageSummary, importState] = await Promise.all([
    loadStats({ from: loadFrom, to: range.to, metricKeys: OVERVIEW_KEYS }),
    loadStatCoverageSummary(),
    loadImportState(loadFrom, range.to),
  ])

  return (
    <>
      <StatsFilterBar range={range} />
      <div className="space-y-4">
        {reportMonths.length > 0 && (
          <Panel title="Monthly report">
            <MonthlyReportButton months={reportMonths} departments={reportDepartmentOptions()} />
          </Panel>
        )}
        <OverviewTab rows={rows} range={range} coverageSummary={coverageSummary} importState={importState} />
      </div>
    </>
  )
}
