'use client'
// components/admin/deployment-stats/tabs/DisciplineTab.tsx
// The Deployment Statistics Discipline tab: exits (daily + cumulative),
// suspensions/investigations, warnings, and the AWOL notice funnel. No KPI
// strip and no prev-window deltas here (the server page loads [from, to]
// only) — every chart below is a straight shape of `rows` over the visible
// range via the same pure chart-data helpers OverviewTab uses.
//
// Daily counts (exits, suspensions & investigations, AWOL notices sent) are drawn as
// stacked BARS — a day's count is not a trend, and a bar can show the part of it that
// the weekly roster import only estimates (hatched). Stocks (open AWOL cases) and
// the cumulative running total stay areas.
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { StatChartCard } from '@/components/admin/deployment-stats/StatChartCard'
import { StatEraLineChart, type EraLineSeries } from '@/components/admin/deployment-stats/StatEraLineChart'
import { StatStackedChart } from '@/components/admin/deployment-stats/StatStackedChart'
import { PALETTE } from '@/components/admin/deployment-stats/palette'
import {
  buildEraSeries, buildStackedSeries, cumulateStacked, mergeVal, sourceLabel, sumOrNull,
} from '@/lib/deployment-stats/chart-data'
import { importDaysFromState, stackedTableColumns } from '@/lib/deployment-stats/chart-view'
import { coverageFor, defaultAggregateFor, dimLabel } from '@/lib/deployment-stats/coverage'
import {
  leadInAxis, rowsWithValues, stackedAverage, stackedChartModel, stackedMetricsModel, withAverageColumn,
  type LeadIn, type MetricPart,
} from '@/lib/deployment-stats/tab-charts'
import { EXITS_WATCH_LEVEL } from '@/lib/deployment-stats/thresholds'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'

type Props = {
  rows: StatRow[]
  range: ResolvedRange
  /** Roster-import state per day, projected on the server (loadImportState): marks the days no
   *  import has covered yet, and names the import runs the estimates were spread from. */
  importState: ImportStateRow[]
  /** The six days before `range.from` (rows + import state, split off on the server) for the 7-day average. */
  leadIn?: LeadIn
}

const DAY_HREF = '/dashboard/admin/deployment/guard-movement?from={day}&to={day}'
const MANUAL_ENTRY_HREF = '/dashboard/admin/deployment/statistics/manual'

// The three exit routes — the same triple as thresholds.ts EXIT_METRICS, with chart labels.
const EXIT_PARTS: MetricPart[] = [
  { key: 'resigned', label: 'Resigned', metricKey: 'resigned', dim: 'total' },
  { key: 'dismissed', label: 'Dismissed', metricKey: 'dismissed', dim: 'total' },
  { key: 'awol_permanent', label: 'AWOL permanent', metricKey: 'awol_notice', dim: '4th' },
]

const SUSPENSION_PARTS: MetricPart[] = [
  { key: 'suspensions', label: 'Suspensions', metricKey: 'suspension', dim: 'total' },
  { key: 'under_investigation', label: 'Under investigation', metricKey: 'under_investigation', dim: 'total' },
]

export function DisciplineTab({ rows, range, importState, leadIn }: Props) {
  const { from, to, granularity } = range
  // Every import run day the loader saw (the "Import 28 Oct" lines); the state itself marks the
  // days no import has covered yet. Both are server data, never the clock.
  const importDays = importDaysFromState(importState)
  const flowOpts = { from, to, granularity, aggregate: 'sum' as const }
  // …and the lead-in days the 7-day average reaches back to (day granularity only).
  const leadOpts = { aggregate: 'sum' as const, ...leadInAxis(from) }
  const leadRows = leadIn?.rows ?? []

  // ── Chart 1: Daily exits ──────────────────────────────────────────────
  // Flow metric — explicit aggregate 'sum'. Stacked bars: the bar's height IS the total exits for
  // the day, which is what EXITS_WATCH_LEVEL (a COMBINED threshold: resigned + dismissed +
  // awol_permanent >= 3/day) compares against — three separate lines can each sit under 3 on a
  // day whose SUM crosses it. Exits come from exit dates (the sheet's, or the day a movement
  // took effect), never from the roster import's spread, so there is no import line or
  // awaiting band here.

  const resignedCoverage = coverageFor('resigned')
  const exitsChart = stackedMetricsModel(rows, EXIT_PARTS, flowOpts)
  const exitsAverage = stackedAverage(exitsChart, leadIn ? stackedMetricsModel(leadRows, EXIT_PARTS, leadOpts) : null, granularity)
  // The table keeps its Total and Source columns (Source = the era of the resignations row).
  const resignedSource = buildEraSeries(rows, 'resigned', 'total', {
    from, to, granularity, aggregate: 'sum', reliableFrom: resignedCoverage?.reliableFrom,
  })
  const exitsTableRows = exitsChart.tableRows.map((r, i) => ({
    ...r,
    total: sumOrNull(EXIT_PARTS.map((p) => r[p.key] as number | null)),
    source: sourceLabel(resignedSource[i]),
  }))
  const exitsTable = withAverageColumn(exitsTableRows, [
    ...exitsChart.tableColumns,
    { key: 'total', label: 'Total' },
    { key: 'source', label: 'Source' },
  ], exitsAverage)

  // ── Chart 2: Cumulative exits ─────────────────────────────────────────
  // The same stacked exits rows run through cumulateStacked (an area: a running total is a
  // level, not a day's count).

  const cumulativeExitsRows = cumulateStacked(exitsChart.rows, EXIT_PARTS.map((p) => p.key))
  const cumulativeExitsDims = EXIT_PARTS.map(({ key, label }) => ({ key, label }))

  // ── Chart 3: Suspensions & investigations ────────────────────────────
  // Bars stacked on one axis; the part the roster import spreads is hatched, import days are
  // marked and the days no import has covered yet are shaded.

  const suspensionCoverage = coverageFor('suspension')
  const suspensionChart = stackedMetricsModel(rows, SUSPENSION_PARTS, { ...flowOpts, importState })
  const suspensionAverage = stackedAverage(suspensionChart, leadIn
    ? stackedMetricsModel(leadRows, SUSPENSION_PARTS, { ...leadOpts, importState: leadIn.importState }) : null, granularity)
  const suspensionSource = buildEraSeries(rows, 'suspension', 'total', {
    from, to, granularity, aggregate: 'sum', reliableFrom: suspensionCoverage?.reliableFrom,
  })
  const suspensionTableRows = suspensionChart.tableRows.map((r, i) => ({
    ...r,
    source: sourceLabel(suspensionSource[i]),
  }))
  const suspensionTable = withAverageColumn(
    suspensionTableRows, [...suspensionChart.tableColumns, { key: 'source', label: 'Source' }], suspensionAverage,
  )

  // ── Chart 4: Warnings ──────────────────────────────────────────────────
  // Chart plots `total` only; the table view additionally surfaces the
  // sheet-era `double`/`triple` split via a separate buildStackedSeries call
  // over the same axis (index-aligned, same convention as above).

  const warningCoverage = coverageFor('warning')
  const warningTotalPoints = buildEraSeries(rows, 'warning', 'total', {
    from, to, granularity, aggregate: 'sum', reliableFrom: warningCoverage?.reliableFrom,
  })
  const warningSeries: EraLineSeries[] = [
    { key: 'warning', label: 'Warnings', color: PALETTE[0], points: warningTotalPoints },
  ]

  const warningDoubleTriple = buildStackedSeries(rows, 'warning', ['double', 'triple'], {
    from, to, granularity, aggregate: 'sum',
  })

  const warningTableRows = warningTotalPoints.map((p, i) => ({
    day: p.day,
    total: mergeVal(p),
    double: warningDoubleTriple[i].double,
    triple: warningDoubleTriple[i].triple,
    source: sourceLabel(p),
  }))
  const warningTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'total', label: 'Total' },
    { key: 'double', label: 'Double offence' },
    { key: 'triple', label: 'Triple offence' },
    { key: 'source', label: 'Source' },
  ]
  // Empty is decided by what the chart PLOTS (the total), apart from the table/CSV: a range with only the
  // hand-tallied double/triple split still offers it in the table (U5).
  const warningPlottedEmpty = warningTotalPoints.every((p) => mergeVal(p) === null)
  const warningTable = rowsWithValues(warningTableRows, ['total', 'double', 'triple'])

  // ── Chart 5: AWOL notices — two charts, one card ──────────────────────
  // Notices SENT are a flow (bars; the 1st notice is import-fed, so it can be ≈); the OPEN
  // cases by stage are a stock (area, averaged over the bucket).

  const noticesChart = stackedChartModel(
    rows,
    'awol_notice',
    ['1st', '2nd', '3rd', '4th'].map((d) => ({ key: d, label: dimLabel('awol_notice', d) })),
    { ...flowOpts, importState },
  )
  const noticesAverage = stackedAverage(noticesChart, leadIn ? stackedChartModel(
    leadRows, 'awol_notice', noticesChart.dims, { ...leadOpts, importState: leadIn.importState },
  ) : null, granularity)

  const openCasesChart = stackedChartModel(
    rows,
    'awol_cases_open_by_seq',
    ['0', '1', '2', '3', '4'].map((d) => ({ key: d, label: dimLabel('awol_cases_open_by_seq', d) })),
    { from, to, granularity, aggregate: defaultAggregateFor('awol_cases_open_by_seq') },
  )

  const awolTableRows = noticesChart.tableRows.map((r, i) => ({
    ...r,
    open_0: openCasesChart.rows[i]['0'],
    open_1: openCasesChart.rows[i]['1'],
    open_2: openCasesChart.rows[i]['2'],
    open_3: openCasesChart.rows[i]['3'],
    open_4: openCasesChart.rows[i]['4'],
  }))
  const awolTable = withAverageColumn(awolTableRows, [
    ...noticesChart.tableColumns,
    { key: 'open_0', label: `Open — ${dimLabel('awol_cases_open_by_seq', '0')}` },
    { key: 'open_1', label: `Open — ${dimLabel('awol_cases_open_by_seq', '1')}` },
    { key: 'open_2', label: `Open — ${dimLabel('awol_cases_open_by_seq', '2')}` },
    { key: 'open_3', label: `Open — ${dimLabel('awol_cases_open_by_seq', '3')}` },
    { key: 'open_4', label: `Open — ${dimLabel('awol_cases_open_by_seq', '4')}` },
  ], noticesAverage)
  const awolIsEmpty = noticesChart.isEmpty && openCasesChart.isEmpty

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2">
        <StatChartCard
          title="Daily exits"
          metricKeys={['resigned', 'dismissed', 'awol_notice']}
          description="Click a day to open Guard Movement for that day."
          filename="daily-exits"
          tableRows={exitsTable.tableRows}
          tableColumns={exitsTable.tableColumns}
          isEmpty={exitsChart.isEmpty}
          headerSlot={
            <Link
              href="/dashboard/admin/anomalies/exit-spike"
              className={cn('inline-flex h-6 items-center rounded-md border border-gray-200 px-2 text-xs font-medium text-gray-700 transition-colors hover:bg-muted', TAP_MD)}
            >
              View flagged spike days
            </Link>
          }
        >
          <StatStackedChart
            rows={exitsChart.rows}
            dims={exitsChart.dims}
            kind="bar"
            reliableFrom={resignedCoverage?.reliableFrom}
            thresholds={[{ ...EXITS_WATCH_LEVEL, labelPlacement: 'outside-right' }]}
            dayHref={DAY_HREF}
            bucketInfo={exitsChart.info}
            granularity={granularity}
            rollingAverage={exitsAverage}
          />
        </StatChartCard>
      </div>

      <StatChartCard
        title="Cumulative exits"
        metricKeys={['resigned', 'dismissed', 'awol_notice']}
        description="Running total of observed exits in the selected range."
        filename="cumulative-exits"
        tableRows={cumulativeExitsRows}
        tableColumns={stackedTableColumns(cumulativeExitsDims)}
        isEmpty={exitsChart.isEmpty}
      >
        <StatStackedChart rows={cumulativeExitsRows} dims={cumulativeExitsDims} kind="area" />
      </StatChartCard>

      <StatChartCard
        title="Suspensions & investigations"
        metricKeys={['suspension', 'under_investigation']}
        filename="suspensions-investigations"
        tableRows={suspensionTable.tableRows}
        tableColumns={suspensionTable.tableColumns}
        isEmpty={suspensionChart.isEmpty}
      >
        <StatStackedChart
          rows={suspensionChart.rows}
          dims={suspensionChart.dims}
          kind="bar"
          reliableFrom={suspensionCoverage?.reliableFrom}
          bucketInfo={suspensionChart.info}
          importDays={importDays}
          granularity={granularity}
          rollingAverage={suspensionAverage}
        />
      </StatChartCard>

      <StatChartCard
        title="Warnings"
        metricKeys={['warning']}
        filename="warnings"
        tableRows={warningTable}
        tableColumns={warningTableColumns}
        isEmpty={warningPlottedEmpty}
        emptyState={{
          text: 'No warning totals recorded for this range. The double/triple-offence split can be hand-tallied —',
          action: { href: MANUAL_ENTRY_HREF, label: 'Manual Entry →' },
        }}
      >
        <StatEraLineChart series={warningSeries} reliableFrom={warningCoverage?.reliableFrom} />
      </StatChartCard>

      <div className="lg:col-span-2">
        <StatChartCard
          title="AWOL notices"
          metricKeys={['awol_notice', 'awol_cases_open_by_seq']}
          filename="awol-notices"
          tableRows={awolTable.tableRows}
          tableColumns={awolTable.tableColumns}
          isEmpty={awolIsEmpty}
        >
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              Open AWOL Notices →{' '}
              <Link href="/dashboard/admin/deployment/awol-notices/active" className={cn('inline-flex items-center md:inline underline', TAP_MD)}>
                view active queue
              </Link>
            </p>
            <p className="text-xs text-muted-foreground">
              Sent columns count notices in the period; Open columns are the average open cases during it.{noticesAverage ? ' The dark line is the 7-day average of notices sent.' : ''}
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <p className="text-xs font-medium text-muted-foreground">Notices sent</p>
                <StatStackedChart
                  rows={noticesChart.rows}
                  dims={noticesChart.dims}
                  kind="bar"
                  bucketInfo={noticesChart.info}
                  importDays={importDays}
                  granularity={granularity}
                  rollingAverage={noticesAverage}
                />
              </div>
              <div>
                <p className="text-xs font-medium text-muted-foreground">Open cases by stage</p>
                <StatStackedChart rows={openCasesChart.rows} dims={openCasesChart.dims} kind="area" />
              </div>
            </div>
          </div>
        </StatChartCard>
      </div>
    </div>
  )
}
