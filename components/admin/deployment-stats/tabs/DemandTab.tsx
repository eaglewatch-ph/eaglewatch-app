'use client'
// components/admin/deployment-stats/tabs/DemandTab.tsx
// The Deployment Statistics Demand tab: lacking-relievers pressure (both
// ratios, then an O8 client-group drill-down driven by this tab's own
// `ratio`/`group` URL params), the temporary-out mix folded to top-4 + other,
// and the guards-without-a-day-off lower bound (app-era only — the sheet-era
// row is a different-scale formula and must never be plotted alongside it).
import { StatChartCard } from '@/components/admin/deployment-stats/StatChartCard'
import { StatEraLineChart, type EraLineSeries } from '@/components/admin/deployment-stats/StatEraLineChart'
import { StatStackedChart } from '@/components/admin/deployment-stats/StatStackedChart'
import { PALETTE, pairColors } from '@/components/admin/deployment-stats/palette'
import {
  buildEraSeries, buildStackedSeries, mergeVal, sourceLabel, sumDimsToGroups, topDims,
} from '@/lib/deployment-stats/chart-data'
import {
  coverageFor, defaultAggregateFor, dimLabel, GDS_WITHOUT_DAYOFF_THRESHOLD_DAYS,
} from '@/lib/deployment-stats/coverage'
import { useUrlParams } from '@/lib/use-url-params'
import { SegmentedControl } from '@/components/admin/deployment-stats/SegmentedControl'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { StatRow } from '@/lib/deployment-stats/types'

type RatioParam = '4_1' | '6_1'
type GroupParam = 'all' | 'metroManila' | 'province'

type Props = {
  rows: StatRow[]
  range: ResolvedRange
  ratio: RatioParam
  group: GroupParam
}

const RATIO_OPTIONS: Array<{ value: RatioParam; label: string }> = [
  { value: '4_1', label: '4:1' },
  { value: '6_1', label: '6:1' },
]

const GROUP_OPTIONS: Array<{ value: GroupParam; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'metroManila', label: 'Metro Manila' },
  { value: 'province', label: 'Province' },
]

/** The series of one panel named beside the plot, top of the stack first (the order the bands are stacked), each
 *  with its own colour — a direct label rather than a legend to match back (U14). It is the panel's only list of
 *  series: the chart's own legend is hidden (hideSeriesLegend), so no series is named twice. */
function StackLabels({ title, dims }: { title: string; dims: Array<{ key: string; label: string; color: string }> }) {
  return (
    <ul aria-label={`${title} series, top of the stack first`} className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
      {[...dims].reverse().map((d) => (
        <li key={d.key} className="inline-flex items-center gap-1">
          <span aria-hidden="true" className="inline-block h-2.5 w-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: d.color }} />
          {d.label}
        </li>
      ))}
    </ul>
  )
}

export function DemandTab({ rows, range, ratio, group }: Props) {
  const { writeParams } = useUrlParams()
  const { from, to, granularity } = range

  // ── Chart 1: Lacking relievers — 4:1 vs 6:1 ────────────────────────────
  // Both ratios read the same `total` dim of their own metric key. Both
  // metrics share one coverage entry's shape (reliableFrom, dimGroups), so
  // `lacking_relievers_4_1`'s coverage stands in for both lines.

  const relieversCoverage = coverageFor('lacking_relievers_4_1')
  const relieversAggregate = defaultAggregateFor('lacking_relievers_4_1')
  const allowDecimals = granularity !== 'day'

  const ratio41Points = buildEraSeries(rows, 'lacking_relievers_4_1', 'total', {
    from, to, granularity, aggregate: relieversAggregate, reliableFrom: relieversCoverage?.reliableFrom,
  })
  const ratio61Points = buildEraSeries(rows, 'lacking_relievers_6_1', 'total', {
    from, to, granularity, aggregate: relieversAggregate, reliableFrom: relieversCoverage?.reliableFrom,
  })

  const ratiosSeries: EraLineSeries[] = [
    { key: 'ratio_4_1', label: '4:1 ratio', color: PALETTE[0], points: ratio41Points },
    { key: 'ratio_6_1', label: '6:1 ratio', color: PALETTE[1], points: ratio61Points },
  ]

  const ratiosTableRows = ratio41Points.map((p, i) => ({
    day: p.day,
    ratio_4_1: mergeVal(p),
    ratio_6_1: mergeVal(ratio61Points[i]),
    source: sourceLabel(p),
  }))
  const ratiosTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'ratio_4_1', label: '4:1 ratio' },
    { key: 'ratio_6_1', label: '6:1 ratio' },
    { key: 'source', label: 'Source' },
  ]
  const ratiosIsEmpty = ratiosTableRows.every((r) => r.ratio_4_1 === null && r.ratio_6_1 === null)

  // ── Chart 2: Lacking relievers by client group (O8 drill-down) ────────
  // Ratio + group selection live in the URL (this tab's own params) so the
  // choice survives a reload/share. Facets stay ≤5 series each by splitting
  // Metro Manila (5 dims) and Province (4 dims) into separate stacks instead
  // of one 9-color combined stack.

  const metricKey = ratio === '6_1' ? 'lacking_relievers_6_1' : 'lacking_relievers_4_1'
  const dimGroups = coverageFor('lacking_relievers_4_1')!.dimGroups!
  const metroDims = dimGroups.metroManila
  const provinceDims = dimGroups.province

  const setRatio = (next: RatioParam) => {
    writeParams((sp) => {
      if (next === '4_1') sp.delete('ratio')
      else sp.set('ratio', next)
    })
  }
  const setGroup = (next: GroupParam) => {
    writeParams((sp) => {
      if (next === 'all') sp.delete('group')
      else sp.set('group', next)
    })
  }

  const facetDefs: Array<{ key: 'metroManila' | 'province'; label: string; dims: string[] }> =
    group === 'metroManila'
      ? [{ key: 'metroManila', label: 'Metro Manila', dims: metroDims }]
      : group === 'province'
        ? [{ key: 'province', label: 'Province', dims: provinceDims }]
        : [
            { key: 'metroManila', label: 'Metro Manila', dims: metroDims },
            { key: 'province', label: 'Province', dims: provinceDims },
          ]

  // One palette for the pair: nine colours shared out between the two panels, so no colour means two different
  // series side by side. Taken for BOTH panels whatever the group filter shows, so a series keeps its colour.
  const pairPalette = pairColors([metroDims.length, provinceDims.length])
  const facets = facetDefs.map((f) => ({
    ...f,
    rows: buildStackedSeries(rows, metricKey, f.dims, { from, to, granularity, aggregate: 'avg' }),
    chartDims: f.dims.map((d, i) => ({
      key: d, label: dimLabel(metricKey, d), color: pairPalette[f.key === 'metroManila' ? 0 : 1][i],
    })),
  }))

  // Shared y-axis top across BOTH facets when they're shown side by side —
  // otherwise each StatStackedChart auto-scales independently and a small
  // Province stack would render at the same visual height as a much bigger
  // Metro Manila one (the small-multiples pitfall). Single-facet views
  // (group !== 'all') pass no yMax — nothing to compare against, so
  // auto-scale is fine alone. Undefined (not 0) in the degenerate
  // all-empty case, so an empty range still auto-scales instead of
  // collapsing the axis to [0, 0].
  const facetYMax =
    facets.length > 1
      ? (() => {
          let max = 0
          for (const f of facets) {
            for (const row of f.rows) {
              const total = f.dims.reduce((s, d) => s + (row[d] ?? 0), 0)
              if (total > max) max = total
            }
          }
          return max > 0 ? Math.ceil(max) : undefined
        })()
      : undefined

  const groupsTableRows = (facets[0]?.rows ?? []).map((r, i) => {
    const row: { day: string } & Record<string, number | null> = { day: r.day } as never
    for (const f of facets) for (const d of f.dims) row[d] = f.rows[i][d]
    return row
  })
  const groupsTableColumns = [
    { key: 'day', label: 'Day' },
    ...facets.flatMap((f) => f.chartDims),
  ]
  const groupsAllDims = facets.flatMap((f) => f.dims)
  const groupsIsEmpty = groupsTableRows.every((r) => groupsAllDims.every((d) => r[d] === null))

  // ── Chart 3: Temporary out by type ──────────────────────────────────────
  // Top-4 dims by summed value get their own series; everything else folds
  // into 'other'. sumDimsToGroups preserves metric_key, so buildStackedSeries
  // still filters on 'temporary_out' over the re-keyed rows.

  const temporaryOutCoverage = coverageFor('temporary_out')
  // Range-relative on purpose: top4 is the top 4 dims of the RANGE currently
  // being viewed, not a fixed set — changing the date range can change which
  // dims qualify, so a series' color (assigned by index into PALETTE) can
  // remap between visits. Accepted trade-off for keeping the stack ≤5 series.
  const top4 = topDims(rows, 'temporary_out', 4)
  const temporaryOutGroups = Object.fromEntries(top4.map((d) => [d, [d]]))
  const temporaryOutRegrouped = sumDimsToGroups(rows, 'temporary_out', temporaryOutGroups)
  const temporaryOutDims = [...top4, 'other']
  const temporaryOutRows = buildStackedSeries(temporaryOutRegrouped, 'temporary_out', temporaryOutDims, {
    from, to, granularity, aggregate: 'avg',
  })
  const temporaryOutChartDims = temporaryOutDims.map((d) => ({
    key: d, label: d === 'other' ? 'Other' : dimLabel('temporary_out', d),
  }))
  const temporaryOutTableColumns = [{ key: 'day', label: 'Day' }, ...temporaryOutChartDims]
  const temporaryOutIsEmpty = temporaryOutRows.every((r) => temporaryOutDims.every((d) => r[d] === null))

  // ── Chart 4: Guards without a day off — APP ERA ONLY ────────────────────
  // Data-honesty rule: the sheet-era row is a formula on a different scale
  // (lacking relievers x 6), not a real head count — it must never be
  // plotted next to the app-era figure. Filtering rows to source==='app'
  // BEFORE buildEraSeries means the sheet era simply never enters the shape.

  const gdsCoverage = coverageFor('gds_without_dayoff_4_1')
  const appOnlyRows = rows.filter((r) => r.source === 'app')
  const gdsPoints = buildEraSeries(appOnlyRows, 'gds_without_dayoff_4_1', '', {
    from, to, granularity, aggregate: 'avg', reliableFrom: gdsCoverage?.reliableFrom,
  })
  const gdsSeries: EraLineSeries[] = [
    { key: 'gds', label: 'Guards', color: PALETTE[0], points: gdsPoints },
  ]
  const gdsTableRows = gdsPoints.map((p) => ({ day: p.day, guards: mergeVal(p) }))
  const gdsTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'guards', label: 'Guards' },
  ]
  const gdsIsEmpty = gdsTableRows.every((r) => r.guards === null)

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2">
        <StatChartCard
          title="Lacking relievers — 4:1 vs 6:1"
          metricKeys={['lacking_relievers_4_1', 'lacking_relievers_6_1']}
          description="Click a day to open the Demand page for that day."
          filename="lacking-relievers-ratios"
          tableRows={ratiosTableRows}
          tableColumns={ratiosTableColumns}
          isEmpty={ratiosIsEmpty}
        >
          <StatEraLineChart
            series={ratiosSeries}
            reliableFrom={relieversCoverage?.reliableFrom}
            dayHref="/dashboard/admin/deployment/demand?date={day}"
            allowDecimals={allowDecimals}
          />
        </StatChartCard>
      </div>

      <div className="lg:col-span-2">
        <StatChartCard
          title="Lacking relievers by client group"
          metricKeys={[metricKey]}
          filename={`lacking-relievers-groups-${ratio}-${group}`}
          tableRows={groupsTableRows}
          tableColumns={groupsTableColumns}
          isEmpty={groupsIsEmpty}
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                label="Reliever ratio"
                options={RATIO_OPTIONS}
                value={ratio}
                onChange={(v) => setRatio(v as RatioParam)}
              />
              <SegmentedControl
                label="Client group"
                options={GROUP_OPTIONS}
                value={group}
                onChange={(v) => setGroup(v as GroupParam)}
              />
            </div>
            <div className={facets.length > 1 ? 'grid gap-4 md:grid-cols-2' : ''}>
              {facets.map((f) => (
                <div key={f.key}>
                  {facets.length > 1 && (
                    <p className="text-xs font-medium text-muted-foreground">{f.label}</p>
                  )}
                  <StackLabels title={f.label} dims={f.chartDims} />
                  <StatStackedChart
                    rows={f.rows}
                    dims={f.chartDims}
                    kind="area"
                    reliableFrom={relieversCoverage?.reliableFrom}
                    yMax={facetYMax}
                    hideSeriesLegend
                  />
                </div>
              ))}
            </div>
          </div>
        </StatChartCard>
      </div>

      <div className="lg:col-span-2">
        <StatChartCard
          title="Temporary out by type"
          metricKeys={['temporary_out']}
          description="The old spreadsheet only recorded 8 of the 12 groups, so its totals are lower than the app's by design."
          filename="temporary-out"
          tableRows={temporaryOutRows}
          tableColumns={temporaryOutTableColumns}
          isEmpty={temporaryOutIsEmpty}
        >
          <StatStackedChart
            rows={temporaryOutRows}
            dims={temporaryOutChartDims}
            kind="area"
            reliableFrom={temporaryOutCoverage?.reliableFrom}
          />
        </StatChartCard>
      </div>

      <StatChartCard
        title="Guards without a day off"
        metricKeys={['gds_without_dayoff_4_1']}
        description={`Guards with ${GDS_WITHOUT_DAYOFF_THRESHOLD_DAYS}+ recorded duty days in a row. Streaks at sites that had not started filing are left out. Rule changed 30 Dec 2026 to include streaks after an unfiled day off; earlier days were recalculated, so reports sent before then show lower numbers.`}
        filename="guards-without-dayoff"
        tableRows={gdsTableRows}
        tableColumns={gdsTableColumns}
        isEmpty={gdsIsEmpty}
      >
        <StatEraLineChart
          series={gdsSeries}
          reliableFrom={gdsCoverage?.reliableFrom}
          allowDecimals={allowDecimals}
        />
      </StatChartCard>
    </div>
  )
}
