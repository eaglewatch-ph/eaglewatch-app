'use client'
// components/admin/deployment-stats/tabs/OverviewTab.tsx
// The Deployment Statistics landing tab: a 6-tile KPI strip, two charts (guard
// balance as an era-aware line, movements in/out/net as diverging bars with the
// net over them), and the handover + coverage reference panels. Everything below the RSC boundary — `rows`,
// `importState` and `coverageSummary` are plain data the server page loaded once
// for prevFrom→to; all shaping happens here with the pure chart-data helpers.
//
// Numbers the roster import only estimates (net movement; the movements
// chart) carry through as ≈: the tile prints "≈3" (formatStatValue), the chart
// hatches the estimated part of a bar and hollows the net's estimated points,
// draws the import days and shades the days no import has covered yet. Exact tiles
// and charts look exactly as they always did.
import { AlertTriangle, ArrowRightLeft, Building2, LogOut, UserX, Users } from 'lucide-react'
import { KpiTile } from '@/components/dashboard/KpiTile'
import { StatChartCard } from '@/components/admin/deployment-stats/StatChartCard'
import { StatEraLineChart, type EraLineSeries } from '@/components/admin/deployment-stats/StatEraLineChart'
import { StatStackedChart } from '@/components/admin/deployment-stats/StatStackedChart'
import { HandoverPanel } from '@/components/admin/deployment-stats/HandoverPanel'
import { DataCoveragePanel } from '@/components/admin/deployment-stats/DataCoveragePanel'
import { PALETTE } from '@/components/admin/deployment-stats/palette'
import {
  awaitingDaySet, bucketEraPoints, buildEraSeries, netSeries, sparkline, mergeVal, sourceLabel, sumSparklines,
} from '@/lib/deployment-stats/chart-data'
import { gapAwaitingDays } from '@/lib/deployment-stats/covered'
import { buildStatHeadlines, type HeadlineKey } from '@/lib/deployment-stats/headlines'
import { importDaysFromState, rollingAverage } from '@/lib/deployment-stats/chart-view'
import { coverageFor, defaultAggregateFor } from '@/lib/deployment-stats/coverage'
import {
  FLOW_IN_KEY, FLOW_NET_KEY, FLOW_OUT_KEY, eraDayPoints, eraEstimatedCell, eraTableExtras, flowNetModel,
  leadInAxis, leadInOf, withAverageColumn,
} from '@/lib/deployment-stats/tab-charts'
import { EXIT_METRICS } from '@/lib/deployment-stats/thresholds'
import { SUMMARY_STATUS_META, metricSourceStatus } from '@/lib/deployment-stats/summary-source-status'
import type { ChipTone } from '@/components/dashboard/SourceStatusChip'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'
import type { StatCoverageSummary } from '@/lib/deployment-stats/load'

type Props = {
  rows: StatRow[]
  range: ResolvedRange
  coverageSummary: StatCoverageSummary[]
  /** Roster-import state per day (from overviewLoadFrom→to), projected on the server (loadImportState): marks
   *  the days no import has covered yet and names the import runs the estimates came from. */
  importState: ImportStateRow[]
}

/** Net movement's daily sparkline: in.total − out.total per day, era-merged
 *  via the lib's `mergeVal` — there's no single metric key for "net" so it's
 *  built here from the same two era series the chart itself draws, each
 *  reliable-aware via its own metric's `coverageFor(...).reliableFrom` so a
 *  pre-reliable app-ramp day never masquerades as a real reading. */
function netSparkline(rows: StatRow[], from: string, to: string): Array<number | null> {
  const inPoints = buildEraSeries(rows, 'movement_in', 'total', {
    from, to, granularity: 'day', reliableFrom: coverageFor('movement_in')?.reliableFrom,
  })
  const outPoints = buildEraSeries(rows, 'movement_out', 'total', {
    from, to, granularity: 'day', reliableFrom: coverageFor('movement_out')?.reliableFrom,
  })
  return netSeries(inPoints, outPoints).map(mergeVal)
}

/** The tile's source pill — same taxonomy as the Daily Report rows. */
function tileBadge(metricKey: string, dim: string): { label: string; desc: string; tone: ChipTone } {
  const meta = SUMMARY_STATUS_META[metricSourceStatus(metricKey, dim)]
  return { label: meta.label, desc: meta.desc, tone: meta.tone }
}

export function OverviewTab({ rows, range, coverageSummary, importState }: Props) {
  const { from, to, prevFrom, prevTo, granularity } = range

  // ── KPI strip ──────────────────────────────────────────────────────────

  // The numbers come from the shared builder (headlines.ts: the weekly digest and the monthly PDF read the same
  // one). Net movement and exits are sums of import-fed metrics: a day no import has covered yet is unknown, not 0,
  // so they sum COVERED days only and say how many days they left out; the trend compares the same matched covered
  // days of both periods (equal lengths: importState and rows both cover prevFrom→to).
  const awaiting = awaitingDaySet(importState)
  const headlines = buildStatHeadlines(rows, { from, to, prevFrom, prevTo }, importState)
  const headline = (key: HeadlineKey) => headlines.items.find((i) => i.key === key)!

  const tiles = [
    {
      label: 'Active workforce',
      value: headline('active_workforce').valueText,
      icon: Users,
      href: '/dashboard/admin/deployment/statistics',
      trend: headline('active_workforce').trend,
      sparkline: sparkline(rows, 'guard_balance', 'active_workforce', from, to, coverageFor('guard_balance')?.reliableFrom),
      badge: tileBadge('guard_balance', 'active_workforce'),
      hint: [
        'Everyone still on the books: on duty, borrowed, holding an assignment order, on any kind of leave, suspended, under investigation, AWOL but not yet final, reserve or floating. Resigned, dismissed, back-outs, deceased and permanent AWOL are out, and so are applicants still at interview, OJT or new-guard stage.',
        'It is a headcount taken when the nightly job runs and stamped on that day, not a reconstruction of who was active on a past date — so the line can sit flat for several days and still be correct. A day the job did not run carries no reading rather than a zero.',
      ],
    },
    {
      label: 'IDOF deployed / authorized',
      value: headline('idof').valueText,
      icon: Building2,
      href: '/dashboard/admin/deployment/demand',
      trend: headline('idof').trend,
      sparkline: sparkline(rows, 'guard_balance', 'idof_deployed', from, to, coverageFor('guard_balance')?.reliableFrom),
      badge: tileBadge('guard_balance', 'idof_deployed'),
      hint: [
        'On the left, guards actually on post. On the right, the headcount the signed IDOFs entitle us to, worked out for that exact date across every operational site — day and night shifts, permanent and temporary posts.',
        'Authorized comes from the IDOF ledger, not the fixed guard counts on the detachment record, and no site is allowed to fall below zero. Deployed for past days comes from that day’s demand snapshot; days without one are blank, not zero.',
      ],
    },
    {
      label: 'Net movement',
      value: headline('net_movement').valueText,
      icon: ArrowRightLeft,
      href: '/dashboard/admin/deployment/statistics/movements',
      trend: headline('net_movement').trend,
      note: headline('net_movement').note ?? undefined,
      sparkline: gapAwaitingDays(netSparkline(rows, from, to), from, awaiting),
      sparklineBreakAtNulls: headline('net_movement').awaitingDays > 0,
      badge: tileBadge('movement_in', 'total'),
      hint: [
        'Guards who came onto post minus guards who came off, added up across the whole period shown — not a single day.',
        'It counts crossings of the on-post line, so one guard can appear more than once in a period (out on leave, back on duty). From 13 Aug 2026 a day with no status activity counts as zero; an earlier day with none is left out rather than counted as no movement.',
        'The roster import has no date for leave, suspension, investigation or AWOL changes, so each is spread over the days since the previous import and printed with ≈. A figure marked ≈ is an estimate; a plain number is exact.',
      ],
    },
    {
      label: 'Temporary out',
      value: headline('temporary_out').valueText,
      icon: LogOut,
      href: '/dashboard/admin/deployment/statistics/demand',
      trend: headline('temporary_out').trend,
      sparkline: sparkline(rows, 'temporary_out', 'total', from, to, coverageFor('temporary_out')?.reliableFrom),
      badge: tileBadge('temporary_out', 'total'),
      hint: [
        'Guards off post but expected back — training, 201 completion, sick, emergency and vacation leave, suspension, investigation, OJT, maternity and paternity, AWOL not yet final, and the rest.',
        'The figure is the most recent day in the period, not a total of it. The old spreadsheet only recorded eight of these twelve reasons, so the earlier part of this line sits lower for that reason alone — the step up is not a real jump.',
      ],
    },
    {
      // Both ratios, separate values — the same two-figure shape as the IDOF
      // tile. Trend + sparkline stay on 4:1 (the headline ratio); 6:1 is a
      // scaled view of the same shortfall, so one trend line suffices.
      label: 'Lacking relievers (4:1 / 6:1)',
      value: headline('lacking_relievers').valueText,
      icon: AlertTriangle,
      href: '/dashboard/admin/deployment/statistics/demand',
      trend: headline('lacking_relievers').trend,
      sparkline: sparkline(rows, 'lacking_relievers_4_1', 'total', from, to, coverageFor('lacking_relievers_4_1')?.reliableFrom),
      badge: tileBadge('lacking_relievers_4_1', 'total'),
      hint: [
        'How many relief guards we are short of, at the two staffing ratios: one reliever per four posts, and one per six.',
        'Worked out site by site and floored at zero before adding up, so a site with spare relievers never cancels out one that is short. This is the total shortfall, not a net position.',
      ],
    },
    {
      label: 'Exits this period',
      value: headline('exits').valueText,
      icon: UserX,
      href: '/dashboard/admin/deployment/statistics/discipline',
      trend: headline('exits').trend,
      note: headline('exits').note ?? undefined,
      sparkline: gapAwaitingDays(
        sumSparklines(
          EXIT_METRICS.map((m) =>
            sparkline(rows, m.metricKey, m.dim, from, to, coverageFor(m.metricKey)?.reliableFrom),
          ),
        ),
        from,
        awaiting,
      ),
      sparklineBreakAtNulls: headline('exits').awaitingDays > 0,
      badge: tileBadge('resigned', 'total'),
      hint: [
        'Guards who left for good during the period shown: resignations, dismissals, and AWOL cases that reached permanent status.',
        'Back-outs and deaths are not counted as exits here, and neither are the 1st to 3rd AWOL notices — only the 4th, where the case closes as permanent AWOL.',
      ],
    },
  ]

  // ── Chart 1: Guard balance ────────────────────────────────────────────

  const balanceCoverage = coverageFor('guard_balance')
  const balanceAggregate = defaultAggregateFor('guard_balance')
  const balanceOpts = { from, to, granularity, aggregate: balanceAggregate, reliableFrom: balanceCoverage?.reliableFrom }
  const activePoints = buildEraSeries(rows, 'guard_balance', 'active_workforce', balanceOpts)
  const deployedPoints = buildEraSeries(rows, 'guard_balance', 'idof_deployed', balanceOpts)
  const authorizedPoints = buildEraSeries(rows, 'guard_balance', 'idof_authorized', balanceOpts)

  const balanceSeries: EraLineSeries[] = [
    { key: 'active_workforce', label: 'Active workforce', color: PALETTE[0], points: activePoints },
    { key: 'idof_deployed', label: 'IDOF deployed', color: PALETTE[1], points: deployedPoints },
    { key: 'idof_authorized', label: 'IDOF authorized', color: PALETTE[2], points: authorizedPoints },
  ]

  // All three built from the same `balanceOpts` -> identical day axis, so an
  // index zip (same convention as the Movements table below) is safe and
  // keeps `mergeVal` a plain `EraPoint -> number | null` function.
  const balanceTableRows = activePoints.map((p, i) => ({
    day: p.day,
    active_workforce: mergeVal(p),
    idof_deployed: mergeVal(deployedPoints[i]),
    idof_authorized: mergeVal(authorizedPoints[i]),
  }))
  const balanceTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'active_workforce', label: 'Active workforce' },
    { key: 'idof_deployed', label: 'IDOF deployed' },
    { key: 'idof_authorized', label: 'IDOF authorized' },
  ]
  const balanceIsEmpty = balanceTableRows.every(
    (r) => r.active_workforce === null && r.idof_deployed === null && r.idof_authorized === null,
  )

  // ── Chart 2: Movements in / out / net ─────────────────────────────────

  const movementInCoverage = coverageFor('movement_in')
  const movementOutCoverage = coverageFor('movement_out')
  // The state was loaded for prevFrom→to (the tiles' previous window); the chart draws [from, to],
  // so only those days may mark its buckets. The import lines use every run day the loader saw.
  const chartState = importState.filter((st) => st.day >= from && st.day <= to)
  const importDays = importDaysFromState(importState)
  // In and out are daily COUNTS, so they are bars — in above the zero line, out hanging below it, the
  // estimated part of each hatched — with the signed net as a line over them; the per-origin /
  // per-destination stacks live on the Movements tab.
  const inPoints = buildEraSeries(rows, 'movement_in', 'total', {
    from, to, granularity, aggregate: defaultAggregateFor('movement_in'), reliableFrom: movementInCoverage?.reliableFrom,
    importState: chartState,
  })
  const outPoints = buildEraSeries(rows, 'movement_out', 'total', {
    from, to, granularity, aggregate: defaultAggregateFor('movement_out'), reliableFrom: movementOutCoverage?.reliableFrom,
    importState: chartState,
  })
  // The net line is taken per DAY and bucketed after (bucketEraPoints):
  // netting the bucketed in/out bars would subtract sums taken over
  // different observed-day sets whenever one side has gaps the other
  // doesn't. The in/out bars themselves stay bucketed as drawn.
  const netDay = netSeries(
    buildEraSeries(rows, 'movement_in', 'total', {
      from, to, granularity: 'day', reliableFrom: movementInCoverage?.reliableFrom, importState: chartState,
    }),
    buildEraSeries(rows, 'movement_out', 'total', {
      from, to, granularity: 'day', reliableFrom: movementOutCoverage?.reliableFrom, importState: chartState,
    }),
  )
  const netPoints = bucketEraPoints(netDay, granularity, 'sum')

  // The 7-day average of the net (A1), day granularity only. The six days before `from` come from the rows
  // already loaded (overviewLoadFrom reaches back at least that far); the previous-period totals above never read them.
  const leadIn = leadInOf(rows, importState, from)
  const leadAxis = leadInAxis(from)
  const netLead = netSeries(
    buildEraSeries(leadIn.rows, 'movement_in', 'total', {
      ...leadAxis, reliableFrom: movementInCoverage?.reliableFrom, importState: leadIn.importState,
    }),
    buildEraSeries(leadIn.rows, 'movement_out', 'total', {
      ...leadAxis, reliableFrom: movementOutCoverage?.reliableFrom, importState: leadIn.importState,
    }),
  )
  const movementAverage =
    granularity === 'day' ? rollingAverage(eraDayPoints(netDay), { leadIn: eraDayPoints(netLead) }) : undefined

  // What the bars and the net line draw, one displayed value per bucket (the table's own rule).
  const movementChart = flowNetModel(inPoints, outPoints, netPoints)
  const movementDims = [
    { key: FLOW_IN_KEY, label: 'In', color: PALETTE[1] },
    { key: FLOW_OUT_KEY, label: 'Out', color: PALETTE[4] },
  ]
  const movementLines = [{ key: FLOW_NET_KEY, label: 'Net', color: PALETTE[2] }]

  const movementTableRows = inPoints.map((p, i) => ({
    day: p.day,
    in: mergeVal(p),
    in_est: eraEstimatedCell(p),
    out: mergeVal(outPoints[i]),
    out_est: eraEstimatedCell(outPoints[i]),
    net: mergeVal(netPoints[i]),
    net_est: eraEstimatedCell(netPoints[i]),
    source: sourceLabel(p),
    ...eraTableExtras(p),
  }))
  const movementTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'in', label: 'In', estimatedKey: 'in_est' },
    { key: 'out', label: 'Out', estimatedKey: 'out_est' },
    { key: 'net', label: 'Net', estimatedKey: 'net_est' },
    { key: 'source', label: 'Source' },
  ]
  const movementIsEmpty = movementTableRows.every((r) => r.in === null && r.out === null)
  const movementTable = withAverageColumn(movementTableRows, movementTableColumns, movementAverage)

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {tiles.map((tile) => (
          <KpiTile key={tile.label} {...tile} />
        ))}
      </div>

      <StatChartCard
        title="Guard balance"
        metricKeys={['guard_balance']}
        filename={`guard-balance-${from}-to-${to}`}
        tableRows={balanceTableRows}
        tableColumns={balanceTableColumns}
        isEmpty={balanceIsEmpty}
      >
        <StatEraLineChart
          series={balanceSeries}
          reliableFrom={balanceCoverage?.reliableFrom}
          allowDecimals={granularity !== 'day'}
          yDomain="fit"
        />
      </StatChartCard>

      <StatChartCard
        title="Movements in / out / net"
        metricKeys={['movement_in', 'movement_out']}
        description={`Guards in are bars above the zero line, guards out are bars below it, and the coloured line is the net (in − out).${movementAverage ? ' The dark line is the 7-day average of the net.' : ''} Click a day to open Guard Movement for that day.`}
        filename={`movements-in-out-net-${from}-to-${to}`}
        tableRows={movementTable.tableRows}
        tableColumns={movementTable.tableColumns}
        isEmpty={movementIsEmpty}
      >
        <StatStackedChart
          rows={movementChart.rows}
          dims={movementDims}
          kind="bar"
          negativeDims={[FLOW_OUT_KEY]}
          lines={movementLines}
          reliableFrom={movementInCoverage?.reliableFrom}
          dayHref="/dashboard/admin/deployment/guard-movement?from={day}&to={day}"
          bucketInfo={movementChart.info}
          rowNotes={movementChart.notes}
          importDays={importDays}
          granularity={granularity}
          rollingAverage={movementAverage}
        />
      </StatChartCard>

      <div className="grid items-start gap-4 xl:grid-cols-2">
        <HandoverPanel />
        <DataCoveragePanel coverageSummary={coverageSummary} />
      </div>
    </>
  )
}
