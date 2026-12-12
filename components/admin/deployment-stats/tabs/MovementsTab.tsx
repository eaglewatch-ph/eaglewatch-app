'use client'
// components/admin/deployment-stats/tabs/MovementsTab.tsx
// The Deployment Statistics Movements tab: in/out grouped stacks (mapping
// both the sheet era's own vocabulary and the app era's raw statuses onto
// one origin/destination scheme via coverage.ts's dimGroups), the resulting
// net flow, and backouts by the status left behind.
import Link from 'next/link'
import { StatChartCard } from '@/components/admin/deployment-stats/StatChartCard'
import { StatEraLineChart, type EraLineSeries } from '@/components/admin/deployment-stats/StatEraLineChart'
import { StatStackedChart } from '@/components/admin/deployment-stats/StatStackedChart'
import { PALETTE } from '@/components/admin/deployment-stats/palette'
import {
  NOT_SPLIT_KEY, NOT_SPLIT_LABEL, bucketEraPoints, buildEraSeries, mergeVal, netSeries, sourceLabel, sumDimsToGroups,
} from '@/lib/deployment-stats/chart-data'
import { importDaysFromState } from '@/lib/deployment-stats/chart-view'
import { coverageFor, dimLabel } from '@/lib/deployment-stats/coverage'
import {
  eraEstimatedCell, eraTableExtras, leadInAxis, stackedAverage, stackedChartModel, withAverageColumn, type LeadIn,
} from '@/lib/deployment-stats/tab-charts'
import type { LoansByDetachment } from '@/lib/deployment-stats/loans-by-detachment'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'

type Props = {
  rows: StatRow[]
  range: ResolvedRange
  /** Roster-import state per day, projected on the server (loadImportState): marks the days no
   *  import has covered yet, and names the import runs the estimates were spread from. */
  importState: ImportStateRow[]
  /** The six days before `range.from` (rows + import state, split off on the server): the first days of the
   *  7-day average read them. Absent = the average starts six days into the range. */
  leadIn?: LeadIn
  /** The Loans by borrowing detachment card, built on the server (names resolved there, #1906). Null/absent = no loan in the range. */
  loansByDetachment?: LoansByDetachment | null
}

const DAY_HREF = '/dashboard/admin/deployment/guard-movement?from={day}&to={day}'

const IN_GROUP_KEYS = ['leave_return', 'pipeline', 'discipline_return', 'duty', 'other']
const IN_GROUP_LABELS: Record<string, string> = {
  leave_return: 'Return from leave',
  pipeline: 'New / pipeline',
  discipline_return: 'Return from discipline',
  duty: 'Duty shuffle',
  other: 'Other',
}

const OUT_GROUP_KEYS = ['leave', 'discipline', 'exit', 'duty', 'other']
const OUT_GROUP_LABELS: Record<string, string> = {
  leave: 'To leave',
  discipline: 'To discipline',
  exit: 'Exits',
  duty: 'Duty shuffle',
  other: 'Other',
}

const GROUP_DESCRIPTION =
  "Sheet-era rows use the encoder's own vocabulary and app-era rows use raw statuses — the grouping maps both onto one scheme. Click a day to open Guard Movement."

const BACKOUT_DIMS = ['interview', 'ojt', 'other']

export function MovementsTab({ rows, range, importState, leadIn, loansByDetachment }: Props) {
  const { from, to, granularity } = range
  // Every import run day the loader saw (the "Import 28 Oct" lines) and the state the series are
  // marked against (the awaiting band + tooltip lines) — both server data, never the clock.
  const importDays = importDaysFromState(importState)
  const modelOpts = { from, to, granularity, aggregate: 'sum' as const, importState }
  // …the same charts shaped over the lead-in days, for the 7-day average (day granularity only).
  const leadOpts = { aggregate: 'sum' as const, ...leadInAxis(from), importState: leadIn?.importState ?? [] }
  const leadRows = leadIn?.rows ?? []

  // ── Chart 1: Movements in — by origin ──────────────────────────────────
  // Bars: a day's movements are a count, not a trend. The roster import's returns to
  // duty land here as ≈ (hatched) bars spread over the days since the previous import.

  const movementInCoverage = coverageFor('movement_in')
  const inGrouped = sumDimsToGroups(rows, 'movement_in', movementInCoverage!.dimGroups!)
  const inChart = stackedChartModel(
    inGrouped, 'movement_in', IN_GROUP_KEYS.map((k) => ({ key: k, label: IN_GROUP_LABELS[k] })), modelOpts,
  )
  const inAverage = stackedAverage(inChart, leadIn ? stackedChartModel(
    sumDimsToGroups(leadRows, 'movement_in', movementInCoverage!.dimGroups!), 'movement_in',
    inChart.dims, leadOpts,
  ) : null, granularity)
  const inTable = withAverageColumn(inChart.tableRows, inChart.tableColumns, inAverage)

  // ── Chart 2: Movements out — by destination ────────────────────────────

  const movementOutCoverage = coverageFor('movement_out')
  const outGrouped = sumDimsToGroups(rows, 'movement_out', movementOutCoverage!.dimGroups!)
  const outChart = stackedChartModel(
    outGrouped, 'movement_out', OUT_GROUP_KEYS.map((k) => ({ key: k, label: OUT_GROUP_LABELS[k] })), modelOpts,
  )
  const outAverage = stackedAverage(outChart, leadIn ? stackedChartModel(
    sumDimsToGroups(leadRows, 'movement_out', movementOutCoverage!.dimGroups!), 'movement_out',
    outChart.dims, leadOpts,
  ) : null, granularity)
  const outTable = withAverageColumn(outChart.tableRows, outChart.tableColumns, outAverage)

  // ── Chart 3: Net movement ───────────────────────────────────────────────
  // in.total − out.total per era; null unless both sides have a value in
  // that era for the bucket (netSeries — a net computed from half the data
  // would be a lie). The reference line uses movement_in's reliableFrom —
  // movement_out currently shares the same date, so this is a display
  // simplification, not an assumption baked into the math (same coupling
  // convention as DisciplineTab's totalExitsPoints reliableFrom choice).

  // The net is taken per DAY and bucketed after (bucketEraPoints): bucketing
  // in and out first would subtract sums taken over different observed-day
  // sets whenever one side has gaps the other doesn't. A net is signed (it can
  // go below zero) and is not a count of anything, so it stays a line; its
  // points carry the estimate flag (hollow marker) and the awaiting days.
  const inTotalPoints = buildEraSeries(rows, 'movement_in', 'total', {
    from, to, granularity: 'day', aggregate: 'sum', reliableFrom: movementInCoverage?.reliableFrom, importState,
  })
  const outTotalPoints = buildEraSeries(rows, 'movement_out', 'total', {
    from, to, granularity: 'day', aggregate: 'sum', reliableFrom: movementOutCoverage?.reliableFrom, importState,
  })
  const netPoints = bucketEraPoints(netSeries(inTotalPoints, outTotalPoints), granularity, 'sum')
  const netSeriesData: EraLineSeries[] = [
    { key: 'net', label: 'Net (in − out)', color: PALETTE[2], points: netPoints },
  ]
  const netTableRows = netPoints.map((p) => ({
    day: p.day,
    net: mergeVal(p),
    net_est: eraEstimatedCell(p),
    source: sourceLabel(p),
    ...eraTableExtras(p),
  }))
  const netTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'net', label: 'Net', estimatedKey: 'net_est' },
    { key: 'source', label: 'Source' },
  ]
  const netIsEmpty = netTableRows.every((r) => r.net === null)

  // ── Chart 4: Borrowed guard loans (app only) ───────────────────────────────
  // Loans started / returned are counted from the loans themselves, so no roster import has to cover a day first:
  // no awaiting band and no import lines (importState is deliberately not passed to buildEraSeries). They are not
  // part of Movement in / out (the guard stays on duty), so they get a card of their own instead of a stack.
  const loansStartedCoverage = coverageFor('loans_started')
  const loanOpts = { from, to, granularity, aggregate: 'sum' as const, reliableFrom: loansStartedCoverage?.reliableFrom }
  const loansStartedPoints = buildEraSeries(rows, 'loans_started', 'total', loanOpts)
  const loansReturnedPoints = buildEraSeries(rows, 'loans_returned', 'total', {
    ...loanOpts, reliableFrom: coverageFor('loans_returned')?.reliableFrom,
  })
  const loansSeries: EraLineSeries[] = [
    { key: 'started', label: 'Loans started', color: PALETTE[0], points: loansStartedPoints },
    { key: 'returned', label: 'Loans returned', color: PALETTE[1], points: loansReturnedPoints },
  ]
  const loansTableRows = loansStartedPoints.map((p, i) => ({
    day: p.day,
    started: mergeVal(p),
    returned: mergeVal(loansReturnedPoints[i]),
    source: sourceLabel(p),
    ...eraTableExtras(p),
  }))
  const loansTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'started', label: 'Started' },
    { key: 'returned', label: 'Returned' },
    { key: 'source', label: 'Source' },
  ]
  const loansIsEmpty = loansTableRows.every((r) => r.started === null && r.returned === null)

  // ── Chart 5: Backouts ────────────────────────────────────────────────────
  // Deliberately excludes the 'total' dim from the stack — stacking it alongside the three
  // component dims would double the bar height. Most backouts reach the app through the roster
  // sheet's dates (total only, no status-left-behind split), so the part of the total no split
  // accounts for is drawn as the grey "Not split" segment instead of vanishing.

  const backoutCoverage = coverageFor('backout')
  const backoutChart = stackedChartModel(
    rows,
    'backout',
    [
      ...BACKOUT_DIMS.map((d) => ({ key: d, label: dimLabel('backout', d) })),
      { key: NOT_SPLIT_KEY, label: NOT_SPLIT_LABEL },
    ],
    modelOpts,
  )
  const backoutAverage = stackedAverage(backoutChart, leadIn ? stackedChartModel(
    leadRows, 'backout', backoutChart.dims, leadOpts,
  ) : null, granularity)
  const backoutTable = withAverageColumn(backoutChart.tableRows, backoutChart.tableColumns, backoutAverage)

  // ── Loans by borrowing detachment (table; the rows were built on the server) ───────────────────────────────
  const loansDetTableRows = loansByDetachment
    ? [
        ...loansByDetachment.rows.map((r) => ({ day: r.name, started: r.started, returned: r.returned })),
        { day: 'Total', started: loansByDetachment.total.started, returned: loansByDetachment.total.returned },
      ]
    : []
  const loansDetTableColumns = [
    { key: 'day', label: 'Borrowing detachment' },
    { key: 'started', label: 'Started' },
    { key: 'returned', label: 'Returned' },
  ]

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2">
        <StatChartCard
          title="Movements in — by origin"
          metricKeys={['movement_in']}
          description={GROUP_DESCRIPTION}
          filename="movements-in"
          tableRows={inTable.tableRows}
          tableColumns={inTable.tableColumns}
          isEmpty={inChart.isEmpty}
        >
          <StatStackedChart
            rows={inChart.rows}
            dims={inChart.dims}
            kind="bar"
            reliableFrom={movementInCoverage?.reliableFrom}
            dayHref={DAY_HREF}
            bucketInfo={inChart.info}
            importDays={importDays}
            granularity={granularity}
            rollingAverage={inAverage}
          />
        </StatChartCard>
      </div>

      <div className="lg:col-span-2">
        <StatChartCard
          title="Movements out — by destination"
          metricKeys={['movement_out']}
          description={GROUP_DESCRIPTION}
          filename="movements-out"
          tableRows={outTable.tableRows}
          tableColumns={outTable.tableColumns}
          isEmpty={outChart.isEmpty}
        >
          <StatStackedChart
            rows={outChart.rows}
            dims={outChart.dims}
            kind="bar"
            reliableFrom={movementOutCoverage?.reliableFrom}
            dayHref={DAY_HREF}
            bucketInfo={outChart.info}
            importDays={importDays}
            granularity={granularity}
            rollingAverage={outAverage}
          />
        </StatChartCard>
      </div>

      <StatChartCard
        title="Net movement"
        metricKeys={['movement_in', 'movement_out']}
        filename="net-movement"
        tableRows={netTableRows}
        tableColumns={netTableColumns}
        isEmpty={netIsEmpty}
      >
        <StatEraLineChart
          series={netSeriesData}
          reliableFrom={movementInCoverage?.reliableFrom}
          dayHref={DAY_HREF}
          importDays={importDays}
          granularity={granularity}
        />
      </StatChartCard>

      <StatChartCard
        title="Borrowed guard loans: started and returned"
        metricKeys={['loans_started', 'loans_returned']}
        description="Loans of guards between detachments, from the Borrowed Guards page. Not part of Movements in / out: the guard stays on duty."
        filename="borrowed-guard-loans"
        tableRows={loansTableRows}
        tableColumns={loansTableColumns}
        isEmpty={loansIsEmpty}
      >
        <StatEraLineChart
          series={loansSeries}
          reliableFrom={loansStartedCoverage?.reliableFrom}
          granularity={granularity}
        />
      </StatChartCard>

      {loansByDetachment && (
        <div className="lg:col-span-2">
          <StatChartCard
            title="Loans by borrowing detachment"
            metricKeys={['loans_started', 'loans_returned']}
            description="Loans in the selected range, by the detachment the guard was borrowed into. Click Started to open every loan into that detachment on Borrowed Guards, or Returned for its returned loans (all dates, not just this range)."
            filename="loans-by-borrowing-detachment"
            tableRows={loansDetTableRows}
            tableColumns={loansDetTableColumns}
            isEmpty={false}
          >
            <LoansByDetachmentTable model={loansByDetachment} />
          </StatChartCard>
        </div>
      )}

      <StatChartCard
        title="Backouts"
        metricKeys={['backout']}
        description="Click a day to open Guard Movement."
        filename="backouts"
        tableRows={backoutTable.tableRows}
        tableColumns={backoutTable.tableColumns}
        isEmpty={backoutChart.isEmpty}
      >
        <StatStackedChart
          rows={backoutChart.rows}
          dims={backoutChart.dims}
          kind="bar"
          reliableFrom={backoutCoverage?.reliableFrom}
          dayHref={DAY_HREF}
          bucketInfo={backoutChart.info}
          importDays={importDays}
          granularity={granularity}
          rollingAverage={backoutAverage}
        />
      </StatChartCard>
    </div>
  )
}

function LoansByDetachmentTable({ model }: { model: LoansByDetachment }) {
  const count = (n: number, href: string | null, label: string) =>
    href && n > 0
      // tap-ok: a count inside a dense table cell; its row must not grow
      ? <Link href={href} className="underline decoration-dotted underline-offset-2 hover:text-foreground" aria-label={label}>{n}</Link>
      : n
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <caption className="sr-only">Loans by borrowing detachment</caption>
        <thead>
          <tr className="border-b text-left text-muted-foreground">
            <th scope="col" className="py-1.5 pr-3 font-medium">Borrowing detachment</th>
            <th scope="col" className="py-1.5 px-3 text-right font-medium">Started</th>
            <th scope="col" className="py-1.5 pl-3 text-right font-medium">Returned</th>
          </tr>
        </thead>
        <tbody>
          {model.rows.map((r) => (
            <tr key={r.key} className="border-b last:border-0">
              <th scope="row" className="py-1.5 pr-3 text-left font-normal">{r.name}</th>
              <td className="py-1.5 px-3 text-right tabular-nums">{count(r.started, r.startedHref, `All loans into ${r.name} on Borrowed Guards`)}</td>
              <td className="py-1.5 pl-3 text-right tabular-nums">{count(r.returned, r.returnedHref, `Returned loans into ${r.name} on Borrowed Guards`)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t font-medium">
            <th scope="row" className="py-1.5 pr-3 text-left font-medium">Total</th>
            <td className="py-1.5 px-3 text-right tabular-nums">{model.total.started}</td>
            <td className="py-1.5 pl-3 text-right tabular-nums">{model.total.returned}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}
