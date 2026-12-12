// components/admin/deployment-stats/DataCoveragePanel.tsx
// Per-metric coverage for the Overview tab as a COMPACT STACKED LIST (U6): one entry per METRIC_KEYS entry
// (declared order) — metric name + its quality chip, the short "where the numbers come from" source line, then the
// sheet era, app era and reliable-from as wrapping label/value pairs. The caveat NOTE is not printed here: it is
// long, and the chip's popover already holds it (tap), so printing it too filled the scroll box with one entry.
// Entries align to the TOP (no vertical centring); name + chip and the details stack at 390px and sit in a
// two-column row from md up. Nothing is clipped or dropped: every line wraps inside the card. One plain-English
// line above the list explains the zero floor and the roster-import spreading (≈). The app-era day count is
// "days computed": from the zero floor a quiet day is a written 0, so it counts too.
// Plain presentational — no hooks of its own; the quality chip is CoverageChip ('use client'), which is fine
// since this is only ever mounted inside the already-client OverviewTab tree. The list scrolls inside its own
// max-height region (keyboard-focusable) so 40-odd entries do not stretch the page.
import { coverageFor, IMPORT_SPREAD_COVERAGE_LINE } from '@/lib/deployment-stats/coverage'
import { METRIC_KEYS } from '@/lib/deployment-stats/types'
import type { StatCoverageSummary } from '@/lib/deployment-stats/load'
import { CoverageChip } from './CoverageChip'

type Props = { coverageSummary: StatCoverageSummary[] }

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

export function DataCoveragePanel({ coverageSummary }: Props) {
  const appByMetric = new Map(
    coverageSummary.filter((r) => r.source === 'app').map((r) => [r.metric_key, r]),
  )

  return (
    <div className="min-w-0 rounded-lg border bg-card p-4">
      <h3 className="text-sm font-medium">Data coverage</h3>
      <p className="mt-1 text-xs text-muted-foreground">{IMPORT_SPREAD_COVERAGE_LINE}</p>
      <div
        role="region"
        aria-label="Per-metric data coverage"
        tabIndex={0}
        className="mt-3 max-h-[26rem] min-w-0 overflow-y-auto rounded-md border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ul className="divide-y">
          {METRIC_KEYS.map((key) => {
            const coverage = coverageFor(key)
            if (!coverage) return null
            const appRow = appByMetric.get(key)
            return (
              <li key={key} className="px-3 py-2 text-xs hover:bg-muted/60 md:grid md:grid-cols-[minmax(9rem,12rem)_minmax(0,1fr)] md:items-start md:gap-x-4">
                <div className="flex flex-wrap content-start items-center gap-x-2">
                  <span className="font-medium text-foreground">{coverage.label}</span>
                  <CoverageChip metricKeys={[key]} />
                </div>
                <div className="min-w-0 space-y-1">
                  <p className="break-words">{coverage.source}</p>
                  <dl className="flex flex-wrap gap-x-4 gap-y-0.5">
                    <Fact label="Sheet era">
                      {coverage.sheetEnd ? `${coverage.sheetStart ?? 'Jan 2'} → ${coverage.sheetEnd}` : '—'}
                    </Fact>
                    <Fact label="App era">
                      {appRow ? `${appRow.minDay} → ${appRow.maxDay} (${appRow.days} days computed)` : '—'}
                    </Fact>
                    <Fact label="Reliable from">{coverage.reliableFrom ?? '—'}</Fact>
                  </dl>
                </div>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}
