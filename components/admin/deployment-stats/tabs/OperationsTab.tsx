'use client'
// components/admin/deployment-stats/tabs/OperationsTab.tsx
// The Deployment Statistics Operations tab: beyond-12h extensions (same
// events, two mutually-exclusive splits driven by this tab's own `split` URL
// param), unmanned-post reviews (pre/post nightly-sweep eras), the single
// biometric-violation import window, and accessibility (two DIFFERENT
// measures — sheet grading vs app report volume — shown side by side, never
// merged).
import { StatChartCard } from '@/components/admin/deployment-stats/StatChartCard'
import { CompactEmptyState } from '@/components/admin/deployment-stats/CompactEmptyState'
import { StatEraLineChart, type EraLineSeries } from '@/components/admin/deployment-stats/StatEraLineChart'
import { StatStackedChart } from '@/components/admin/deployment-stats/StatStackedChart'
import { PALETTE } from '@/components/admin/deployment-stats/palette'
import { buildEraSeries, buildStackedSeries, mergeVal, sumDimsToGroups, topDims } from '@/lib/deployment-stats/chart-data'
import { coverageFor, dimLabel, isSheetOnly } from '@/lib/deployment-stats/coverage'
import { provisionalFromYesterday, rowsWithValues } from '@/lib/deployment-stats/tab-charts'
import { UNMANNED_SWEEP_RELIABLE_FROM } from '@/lib/deployment-stats/thresholds'
import { useUrlParams } from '@/lib/use-url-params'
import { SegmentedControl } from '@/components/admin/deployment-stats/SegmentedControl'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { StatRow } from '@/lib/deployment-stats/types'

type SplitParam = 'reason' | 'duration'

type Props = {
  rows: StatRow[]
  range: ResolvedRange
  split: SplitParam
}

const MANUAL_ENTRY_HREF = '/dashboard/admin/deployment/statistics/manual'
/** The one month the biometric import covers — "Show Feb 2026" writes it as a custom range. */
const FEB_2026 = { from: '2026-02-01', to: '2026-02-28' }

const SPLIT_OPTIONS: Array<{ value: SplitParam; label: string }> = [
  { value: 'reason', label: 'By reason' },
  { value: 'duration', label: 'By duration' },
]

export function OperationsTab({ rows, range, split }: Props) {
  const { writeParams, hrefWith } = useUrlParams()
  const { from, to, granularity } = range
  // beyond-12h extensions and unmanned-post reviews are filed after the fact, so the last two
  // days of a range that ends yesterday read low. Derived from the server-passed date — a client
  // render never reads the clock.
  const provisionalFrom = provisionalFromYesterday(range.yesterday)

  // ── Chart 1: Beyond 12 hours — by reason OR by duration ─────────────────
  // The two splits are two different cuts of the SAME extensions, not two
  // different metrics — never render both stacks at once (double-plots the
  // same events, and their totals would visually appear to add up when they
  // don't). `split` lives in the URL so the choice survives a reload/share.

  const beyond12hCoverage = coverageFor('beyond_12h')
  const setSplit = (next: SplitParam) => {
    writeParams((sp) => {
      if (next === 'reason') sp.delete('split')
      else sp.set('split', next)
    })
  }
  const beyond12hDims = split === 'duration' ? ['le4h', 'gt4h'] : ['client_request', 'hazard']
  const beyond12hRows = buildStackedSeries(rows, 'beyond_12h', beyond12hDims, {
    from, to, granularity, aggregate: 'sum',
  })
  const beyond12hChartDims = beyond12hDims.map((d) => ({
    key: d, label: dimLabel('beyond_12h', d),
  }))
  const beyond12hTableColumns = [{ key: 'day', label: 'Day' }, ...beyond12hChartDims]
  const beyond12hIsEmpty = beyond12hRows.every((r) => beyond12hDims.every((d) => r[d] === null))

  // ── Chart 2: Unmanned posts — filed reviews ──────────────────────────────
  // A muted band (not a reliableFrom line) carries the era message — the
  // pre-sweep era isn't just "not yet reliable", it's actively wrong
  // (missing whole days AND inflated on the days it does cover), which the
  // dashed reference-line convention doesn't communicate as strongly as a
  // shaded "don't trust this" region.

  const unmannedDims = ['total_post', 'partial']
  const unmannedRows = buildStackedSeries(rows, 'unmanned_post', unmannedDims, {
    from, to, granularity, aggregate: 'sum',
  })
  const unmannedChartDims = unmannedDims.map((d) => ({ key: d, label: dimLabel('unmanned_post', d) }))
  const unmannedIsEmpty = unmannedRows.every((r) => unmannedDims.every((d) => r[d] === null))

  // `filed` (ALL reviews, incl. fully-manned) is deliberately excluded from
  // the stack above — total_post + partial is a subset of filed, so adding
  // it as a third stacked series would double-count. It still belongs in
  // the table as context for the undercount: built on the SAME bucket axis
  // (identical from/to/granularity/aggregate), so a plain index zip is safe.
  const unmannedFiledRows = buildStackedSeries(rows, 'unmanned_post', ['filed'], {
    from, to, granularity, aggregate: 'sum',
  })
  const unmannedTableRows = unmannedRows.map((r, i) => ({ ...r, filed: unmannedFiledRows[i]?.filed ?? null }))
  const unmannedTableColumns = [
    { key: 'day', label: 'Day' }, ...unmannedChartDims, { key: 'filed', label: 'Reviews filed' },
  ]

  // ── Chart 3: Biometric violations — top 4 + other, only when needed ─────
  // Only one import ever ran (Feb 2 – 17, 2026), well before every default
  // range — the card is usually empty, so its compact empty state carries the "Show Feb 2026" link
  // (U5: a line, not a tall "No data" block).

  const bioPresentDims = new Set(
    rows
      .filter((r) => r.metric_key === 'biometric_violation' && r.dim !== 'total' && r.dim !== '')
      .map((r) => r.dim),
  )
  const bioTop4 = topDims(rows, 'biometric_violation', 4)
  const bioNeedsFold = bioPresentDims.size > 4
  const bioSourceRows = bioNeedsFold
    ? sumDimsToGroups(rows, 'biometric_violation', Object.fromEntries(bioTop4.map((d) => [d, [d]])))
    : rows
  const bioDims = bioNeedsFold ? [...bioTop4, 'other'] : bioTop4
  const bioRows = buildStackedSeries(bioSourceRows, 'biometric_violation', bioDims, {
    from, to, granularity, aggregate: 'sum',
  })
  const bioChartDims = bioDims.map((d) => ({
    key: d, label: d === 'other' ? 'Other' : dimLabel('biometric_violation', d),
  }))
  const bioTableColumns = [{ key: 'day', label: 'Day' }, ...bioChartDims]
  const bioIsEmpty = bioRows.every((r) => bioDims.every((d) => r[d] === null))

  // The same URL params the filter bar writes for a custom range; every other param (g, split …) is kept.
  const feb2026Href = hrefWith((sp) => {
    sp.set('range', 'custom')
    sp.set('from', FEB_2026.from)
    sp.set('to', FEB_2026.to)
  })

  // ── Chart 4: Accessibility — two different measures, side by side ───────
  // The sheet graded sites A–F; the app counts reports filed. Different
  // measures, different scales — each facet gets its OWN y-axis (unlike
  // Demand's same-metric facets, which deliberately share one).

  const accessibilityCategoryGroups: Record<string, string[]> = {
    a: ['a'], b: ['b'], c: ['c'], d: ['d'], e_f: ['e', 'f'],
  }
  const accessibilityCategoryDims = ['a', 'b', 'c', 'd', 'e_f']
  const accessibilityCategoryRegrouped = sumDimsToGroups(
    rows, 'accessibility_category', accessibilityCategoryGroups,
  )
  const accessibilityCategoryRows = buildStackedSeries(
    accessibilityCategoryRegrouped, 'accessibility_category', accessibilityCategoryDims,
    { from, to, granularity, aggregate: 'sum' },
  )
  const accessibilityCategoryChartDims = accessibilityCategoryDims.map((d) => ({
    key: d, label: d === 'e_f' ? 'E + F' : dimLabel('accessibility_category', d),
  }))
  const accessibilityCategoryIsEmpty = accessibilityCategoryRows.every(
    (r) => accessibilityCategoryDims.every((d) => r[d] === null),
  )

  const accessibilityFiledCoverage = coverageFor('accessibility_filed')
  const accessibilityFiledPoints = buildEraSeries(rows, 'accessibility_filed', '', {
    from, to, granularity, aggregate: 'sum', reliableFrom: accessibilityFiledCoverage?.reliableFrom,
  })
  const accessibilityFiledSeries: EraLineSeries[] = [
    { key: 'filed', label: 'Reports filed', color: PALETTE[2], points: accessibilityFiledPoints },
  ]
  const accessibilityFiledIsEmpty = accessibilityFiledPoints.every((p) => mergeVal(p) === null)

  const accessibilityIsEmpty = accessibilityCategoryIsEmpty && accessibilityFiledIsEmpty

  const accessibilityTableRows = accessibilityCategoryRows.map((r, i) => ({
    day: r.day,
    a: r.a,
    b: r.b,
    c: r.c,
    d: r.d,
    e_f: r.e_f,
    filed: mergeVal(accessibilityFiledPoints[i]),
  }))
  const accessibilityTableColumns = [
    { key: 'day', label: 'Day' },
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
    { key: 'c', label: 'C' },
    { key: 'd', label: 'D' },
    { key: 'e_f', label: 'E + F' },
    { key: 'filed', label: 'Reports filed' },
  ]

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2">
        <StatChartCard
          title="Beyond 12 hours"
          metricKeys={['beyond_12h']}
          filename={`beyond-12h-${split}`}
          tableRows={beyond12hRows}
          tableColumns={beyond12hTableColumns}
          isEmpty={beyond12hIsEmpty}
        >
          <div className="space-y-3">
            <SegmentedControl
              label="Split"
              options={SPLIT_OPTIONS}
              value={split}
              onChange={(v) => setSplit(v as SplitParam)}
            />
            <StatStackedChart
              rows={beyond12hRows}
              dims={beyond12hChartDims}
              kind="area"
              reliableFrom={beyond12hCoverage?.reliableFrom}
              provisionalFrom={provisionalFrom}
              granularity={granularity}
            />
          </div>
        </StatChartCard>
      </div>

      <div className="lg:col-span-2">
        <StatChartCard
          title="Unmanned posts — filed reviews"
          metricKeys={['unmanned_post']}
          description="A nightly check has run since Jul 29. Earlier rows only counted when someone opened the page, so they are both incomplete and inflated. The table also shows total reviews filed, for context."
          filename="unmanned-posts"
          tableRows={unmannedTableRows}
          tableColumns={unmannedTableColumns}
          isEmpty={unmannedIsEmpty}
        >
          <StatStackedChart
            rows={unmannedRows}
            dims={unmannedChartDims}
            kind="bar"
            mutedBefore={UNMANNED_SWEEP_RELIABLE_FROM}
            mutedLabel="Pre-sweep era — unreliable"
            provisionalFrom={provisionalFrom}
            granularity={granularity}
          />
        </StatChartCard>
      </div>

      <StatChartCard
        title="Biometric violations"
        metricKeys={['biometric_violation']}
        filename="biometric-violations"
        tableRows={rowsWithValues(bioRows, bioDims)}
        tableColumns={bioTableColumns}
        isEmpty={bioIsEmpty}
        emptyState={{ text: 'Only Feb 2026 has data ·', action: { href: feb2026Href, label: 'Show Feb 2026 →' } }}
      >
        <StatStackedChart rows={bioRows} dims={bioChartDims} kind="bar" />
      </StatChartCard>

      <StatChartCard
        title="Accessibility"
        metricKeys={['accessibility_category', 'accessibility_filed']}
        description="These measure different things: the old spreadsheet graded sites A to F, while the app counts reports filed."
        filename="accessibility"
        tableRows={rowsWithValues(accessibilityTableRows, ['a', 'b', 'c', 'd', 'e_f', 'filed'])}
        tableColumns={accessibilityTableColumns}
        isEmpty={accessibilityIsEmpty}
        emptyState={{
          text: 'No accessibility figures for this range. A–F categories exist only when entered by hand;',
          action: { href: MANUAL_ENTRY_HREF, label: 'Manual Entry →' },
        }}
      >
        {/* Emptiness is per plotted series: an empty chart is replaced by a compact line, the other stays,
            and the combined table/CSV is the card's either way. Both empty = the card-level state above. */}
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            {isSheetOnly('accessibility_category') && !accessibilityCategoryIsEmpty && (
              <p className="mb-1.5 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800">
                Sheet era only — not yet captured in app
              </p>
            )}
            <p className="mb-1 text-xs font-medium text-muted-foreground">A–F categories (sheet era)</p>
            {accessibilityCategoryIsEmpty ? (
              <CompactEmptyState
                text="No A–F categories recorded for this range. They exist only when entered by hand —"
                action={{ href: MANUAL_ENTRY_HREF, label: 'Manual Entry →' }}
              />
            ) : (
              <StatStackedChart rows={accessibilityCategoryRows} dims={accessibilityCategoryChartDims} kind="bar" />
            )}
          </div>
          <div>
            <p className="mb-1 text-xs font-medium text-muted-foreground">Reports filed (app)</p>
            {accessibilityFiledIsEmpty ? (
              <CompactEmptyState text="No accessibility reports were filed in the app in this range." />
            ) : (
              <StatEraLineChart
                series={accessibilityFiledSeries}
                reliableFrom={accessibilityFiledCoverage?.reliableFrom}
              />
            )}
          </div>
        </div>
      </StatChartCard>
    </div>
  )
}
