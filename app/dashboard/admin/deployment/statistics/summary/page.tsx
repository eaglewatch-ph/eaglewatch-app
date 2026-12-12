// The Daily Report tab — the sheet-shaped summary table. No charts.
//
// The table is built HERE, on the server, and handed to the client view as
// plain data: the row registry and the era-shaping helpers never reach the
// browser bundle, and a wide range costs the client no CPU at all.
import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { loadStats, loadManualCoverage, loadImportState } from '@/lib/deployment-stats/load'
import { summaryMetricKeys } from '@/lib/deployment-stats/summary-rows'
import { buildSummaryTable } from '@/lib/deployment-stats/summary-table'
import { manualFreshness, staleManualMetrics } from '@/lib/deployment-stats/manual-staleness'
import { parseSummaryStatus } from '@/lib/deployment-stats/summary-source-status'
import { StatsFilterBar } from '@/components/admin/deployment-stats/StatsFilterBar'
import { SummaryTableView } from '@/components/admin/deployment-stats/SummaryTableView'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Panel } from '@/components/ui/panel'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Daily Report' }

/** URL flags are read-defaults only — like the Demand/Operations tab params,
 *  their presence is never a signal, and anything unparseable falls back to
 *  the default rather than erroring. '0' is the only way to turn a
 *  default-on flag off. */
function flag(raw: string | undefined, defaultOn: boolean): boolean {
  if (raw === '1') return true
  if (raw === '0') return false
  return defaultOn
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    range?: string; from?: string; to?: string; g?: string
    ord?: string; wd?: string; empty?: string; src?: string; cat?: string
  }>
}) {
  const params = await searchParams
  const today = getRequestTodayPHT()
  const range = resolveStatsRange(params, today)
  const category = parseSummaryStatus(params.cat)

  const view = {
    newestFirst: flag(params.ord, true),
    weekdaysOnly: flag(params.wd, false),
    hideEmptyRows: flag(params.empty, true),
    showSources: flag(params.src, false),
    category,
  }

  const [rows, { rows: manualCoverage, failed: coverageFailed }, importState] = await Promise.all([
    loadStats({ from: range.from, to: range.to, metricKeys: summaryMetricKeys() }),
    loadManualCoverage(),
    loadImportState(range.from, range.to),
  ])

  const table = buildSummaryTable(rows, {
    from: range.from,
    to: range.to,
    granularity: range.granularity,
    weekdaysOnly: view.weekdaysOnly,
    hideEmptyRows: view.hideEmptyRows,
    category,
    // Marks columns / cells the roster import has not covered yet (and feeds the ≈ popovers' columns).
    importState,
  })

  const freshness = manualFreshness(manualCoverage)
  const stale = staleManualMetrics(freshness, today)

  return (
    <>
      <StatsFilterBar range={range} />
      <Panel title="Daily report" className="min-w-0 p-3 sm:p-4">
        <p className="-mt-2 mb-3 text-xs text-muted-foreground">
          Every metric is a row and every day is a column, like the daily-report spreadsheet this
          page replaces. Each row says whether the app fills it in, and each number is tinted by
          where it came from.
        </p>
        {coverageFailed && (
          <Alert role="status" className="mb-3 flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
              Couldn&apos;t check when the hand-entered figures were last updated.
            </AlertDescription>
          </Alert>
        )}
        <SummaryTableView
          table={table}
          range={range}
          importState={importState}
          view={view}
          today={today}
          staleManual={stale.map((f) => ({ metricKey: f.metricKey, label: f.label }))}
          // A failed coverage read is "unknown", not "never filled": no entries (the warning above says so).
          manualFreshness={Object.fromEntries(
            (coverageFailed ? [] : freshness).map((f) => [
              f.metricKey,
              { latestManualDay: f.latestManualDay, everFilled: f.everFilled, latestDay: f.latestDay, latestSource: f.latestSource },
            ]),
          )}
        />
      </Panel>
    </>
  )
}
