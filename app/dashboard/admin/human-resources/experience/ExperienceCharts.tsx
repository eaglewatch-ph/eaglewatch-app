// app/dashboard/admin/human-resources/experience/ExperienceCharts.tsx
import Link from 'next/link'
import { ChevronRight, Download } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { HealthBarChart, type BarSeries, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { cn } from '@/lib/utils'
// `TAP_LG` — this page's layout switches at `lg` (the chart grid goes
// `grid-cols-1 → lg:grid-cols-2`), so below it every panel is full-bleed and
// reached with a thumb. See lib/ui/tap-target.ts.
import { TAP_LG } from '@/lib/ui/tap-target'
import { BAND_LABELS, BAND_COLORS, exitReasonLabel, exitSubReasonLabel, EXIT_TRACKING_START_MONTH } from '@/lib/experience/constants'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { monthTick } from '@/lib/experience/trend-clip'
import { ExperienceTrendChart } from './ExperienceTrendChart'
import { ExperienceExitTimingChart } from './ExperienceExitTimingChart'
import { CohortRetentionChart } from './CohortRetentionChart'
import type {
  BandCount, BoomerangByReason, BoomerangBySubReason, EarlyAttritionByReason, ExitTimingPoint, LeaderRow, LoserRow,
  ReasonYears, SubReasonYears, TrendPoint,
} from '@/lib/experience/types'
import type { CohortChartRow } from '@/lib/experience/cohorts'

const EMPLOYEES_LIST = '/dashboard/admin/human-resources/employees/list'

/** Shared class for a panel's outlined CSV / Export affordance. */
const PANEL_ACTION_BTN = cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'inline-flex items-center', TAP_LG)
/** Shared class for a panel's inline text link (drill / clear / worklist). */
const PANEL_ACTION_LINK = cn(
  'inline-flex items-center text-xs font-medium text-link hover:underline',
  TAP_LG,
)

/** The shared Panel with this page's one-line subtitle as its first child. */
function ChartPanel({ title, subtitle, action, children }: {
  title: string; subtitle?: string; action?: React.ReactNode; children: React.ReactNode
}) {
  return (
    <Panel title={title} actions={action}>
      {subtitle && <p className="mb-2 text-xs text-muted-foreground">{subtitle}</p>}
      {children}
    </Panel>
  )
}

export function ExperienceCharts({
  bands, thenBands, thenDate, comparing, medianLabel, compareToggleHref,
  trend, exitTiming, undatedExitCount, reasons, leaderboard, losers, groupBy, boardHrefs, loserHrefs, detFilter,
  cohortRows, unitFiltered, reasonHrefs, reasonFilter, clearReasonHref, tenureFilter, clearTenureHref,
  returnedFilter, clearReturnedHref,
  subReasonFilter, clearSubReasonHref, subReasons, subReasonNotCaptured, subReasonHrefs, subReasonExportHref,
  subReasonFocus,
  exitTimingExportHref, earlyByReason, earlyReasonHrefs, earlyReasonExportHref, earlyBackouts,
  boomerangByReason, boomerangReasonHrefs, boomerangReasonExportHref, boomerangBackouts,
  boomerangBySubReason, boomerangSubReasonHrefs, boomerangSubReasonExportHref,
}: {
  bands: BandCount[]
  thenBands: BandCount[] | null
  thenDate: string | null
  comparing: boolean
  medianLabel: { x: string; label: string } | null
  compareToggleHref: string
  trend: TrendPoint[]; exitTiming: ExitTimingPoint[]; undatedExitCount: number
  reasons: ReasonYears[]; leaderboard: LeaderRow[]; losers: LoserRow[]; groupBy: 'det' | 'client'
  boardHrefs: Record<string, string>; loserHrefs: Record<string, string>
  detFilter: string | null
  cohortRows: CohortChartRow[]
  /** True when a detachment or client filter narrows the page — the
   *  cohort-retention chart itself is always company-wide (the RPC has no
   *  unit facet), so the subtitle must say so rather than implying it's
   *  scoped like every other panel. */
  unitFiltered: boolean
  /** Per-reason deep-link keyed by the chart's category LABEL — clicking a bar
   *  narrows the Lost table below to that exit reason (`?reason=`). */
  reasonHrefs: Record<string, string>
  /** Human label of the active `?reason=` filter, or null. */
  reasonFilter: string | null
  /** Same page with `?reason=` dropped. */
  clearReasonHref: string
  /** Human label of the active `?tenure=` filter (from the "Early exits" KPI
   *  tile), or null. Lives on this panel too because it narrows the same Lost
   *  table this panel's note describes. */
  tenureFilter: string | null
  /** Same page with `?tenure=` dropped. */
  clearTenureHref: string
  /** Human label of the active `?returned=` filter (from the "Boomerang rate"
   *  KPI tile or the who-comes-back panel), or null. */
  returnedFilter: string | null
  /** Same page with `?returned=` dropped. */
  clearReturnedHref: string
  /** Human label of the active `?subreason=` filter, or null. */
  subReasonFilter: string | null
  /** Same page with `?subreason=` dropped. */
  clearSubReasonHref: string
  /** Window-scoped sub-reason breakdown of CAPTURED exits (the "Why they
   *  left" table inside the Lost-by-reason panel). */
  subReasons: SubReasonYears[]
  /** Exits in the window with NO captured sub-reason — reported as coverage,
   *  never plotted as a bucket. */
  subReasonNotCaptured: number
  /** Per-sub-reason deep-link keyed by the CANONICAL value — narrows the Lost
   *  table to that sub-reason (`?subreason=`). */
  subReasonHrefs: Record<string, string>
  /** CSV of the sub-reason breakdown (+ coverage row). */
  subReasonExportHref: string
  /** Concentration lens for the ACTIVE `?subreason=` drill (null when no
   *  drill / no rows): where that sub-reason clusters, by detachment and by
   *  client. `href: null` = synthetic bucket, render unlinked. */
  subReasonFocus: {
    label: string
    byDetachment: { id: string; label: string; count: number; href: string | null }[]
    byClient: { id: string; label: string; count: number; href: string | null }[]
  } | null
  /** CSV of the monthly exit profile (median tenure at exit + early-exit
   *  counts and rate per month). */
  exitTimingExportHref: string
  /** Trailing-12-month early-attrition split by exit reason (back-outs get no
   *  row — they never started; see earlyAttritionByReason). */
  earlyByReason: EarlyAttritionByReason[]
  /** Back-outs in the same trailing-12 window, excluded from the panel above —
   *  named in its footnote so the exclusion is visible, not silent. */
  earlyBackouts: number
  /** Per-reason deep-link keyed by the chart's category LABEL — lands on the
   *  Lost table filtered to that reason AND the under-90-day bucket. */
  earlyReasonHrefs: Record<string, string>
  /** CSV of the by-reason breakdown. */
  earlyReasonExportHref: string
  /** Trailing-12-month boomerang split by exit reason (back-outs get no row —
   *  a stint after a back-out is a first hire, not a return). */
  boomerangByReason: BoomerangByReason[]
  /** Back-outs excluded from the who-comes-back panel — named in its footnote. */
  boomerangBackouts: number
  /** Per-reason deep-link keyed by the CANONICAL reason value — lands on the
   *  Lost table filtered to that reason AND returned=yes. Only reasons with an
   *  observed return get an entry. */
  boomerangReasonHrefs: Record<string, string>
  /** CSV of the boomerang by-reason breakdown. */
  boomerangReasonExportHref: string
  /** Trailing-12-month boomerang split by exit SUB-reason (captured exits
   *  only) — rendered as a second table in the who-comes-back panel, and only
   *  once any exit carries a sub-reason. */
  boomerangBySubReason: BoomerangBySubReason[]
  /** Per-sub-reason deep-link (canonical value) — Lost table filtered to that
   *  sub-reason AND returned=yes. Only sub-reasons with an observed return. */
  boomerangSubReasonHrefs: Record<string, string>
  /** CSV of the boomerang by-sub-reason breakdown. */
  boomerangSubReasonExportHref: string
}) {
  // Distribution is neutral (headcount by band, not a "bad" number) — chart-3
  // (dark blue-teal, informational) keeps it visually distinct from the
  // lost-by-reason panel below, which reuses chart-1 (red) for its actual
  // "loss" semantic. Reusing chart-1 for both would wrongly imply the
  // distribution histogram is itself a bad signal (dataviz: color follows
  // the entity, not position). The Unknown band is a data gap, not a cohort —
  // it wears the shared unknown grey so it can't be misread as a real band.
  //
  // Deep-links carry workforce=active so the landing count matches this
  // chart's population (active workforce; the band facet alone would include
  // terminal guards). Plain string map — serializable across the RSC boundary.
  //
  // Carry the page's detachment filter so the landing list reconciles with
  // the chart. A CLIENT filter can't be carried — the Employees list has no
  // client facet — so client-scoped charts link to the company-wide band
  // (known limit; the workforce+band params still apply).
  const detQs = detFilter ? `&det=${encodeURIComponent(detFilter)}` : ''
  const bandHrefs = Object.fromEntries(
    bands.map(b => [BAND_LABELS[b.band], `${EMPLOYEES_LIST}?band=${encodeURIComponent(b.band)}&workforce=active${detQs}`]),
  )
  const bandColors = { [BAND_LABELS.unknown]: BAND_COLORS.unknown }

  // Plain mode: one teal series (+ unknown grey override). Compare mode:
  // then/now grouped pairs — pair identity is muted-vs-solid, NOT band color
  // (band color would collide with the pair distinction); the per-band grey
  // override only applies single-series, which is fine — the axis label +
  // legend carry "Unknown".
  const bandRows: HealthBarChartRow[] = comparing && thenBands
    ? bands.map((b, i) => ({ band: BAND_LABELS[b.band], then: thenBands[i].count, now: b.count }))
    : bands.map(b => ({ band: BAND_LABELS[b.band], count: b.count }))
  const bandSeries: BarSeries[] = comparing && thenBands
    ? [
        { dataKey: 'then', label: `6 months ago (${thenDate ? monthTick(thenDate.slice(0, 7)) : ''})`, color: 'hsl(var(--muted-foreground))' },
        { dataKey: 'now', label: 'Now', color: 'hsl(var(--chart-3))' },
      ]
    : [{ dataKey: 'count', label: 'Guards', color: 'hsl(var(--chart-3))' }]

  // `guards` rides along per row so the tooltip can say how many guards are
  // behind each years figure (tooltipCountKey below) — 55 years from 41
  // dismissals reads very differently from 55 years from 3. `avgYears` is the
  // same story per head, pre-divided here because the chart takes plain data
  // across the RSC boundary, not a formatter function.
  const reasonRows: HealthBarChartRow[] = reasons.map(r => ({
    reason: exitReasonLabel(r.reason),
    years: Number(r.years.toFixed(1)),
    guards: r.count,
    avgYears: r.count > 0 ? Number((r.years / r.count).toFixed(1)) : 0,
  }))
  const reasonSeries: BarSeries[] = [{ dataKey: 'years', label: 'Years lost', color: 'hsl(var(--chart-1))' }]

  // Early exits by reason. The bar is a HEAD COUNT (not years) — "how many of
  // our brand-new hires walked, and did they quit or were they dismissed?" is
  // a people question, and one 8-year dismissal would dwarf every genuine
  // early exit on a years axis. `dated` rides along as the tooltip's
  // denominator and `earlyPct` as the per-reason rate, which is the actual
  // insight: 12 early AWOLs out of 15 is a very different story from 12 early
  // resignations out of 400. Back-outs never reach this chart
  // (earlyAttritionByReason drops them — they never started); the footnote
  // reports their count instead.
  // Reasons with NO early exit are dropped, not plotted at zero. HealthBarChart
  // passes a numeric `minPointSize` whenever rowHrefs are supplied, and recharts
  // returns a numeric minPointSize unconditionally — so a zero-count bar is
  // inflated to the same 3px a genuine count of 1–3 draws, on a chart whose
  // whole point is the count. It would also inherit the series-level pointer
  // cursor while having no href (page.tsx omits it), i.e. a dead click.
  const earlyReasonRows: HealthBarChartRow[] = earlyByReason
    .filter(r => r.early > 0)
    .map(r => ({
      reason: exitReasonLabel(r.reason),
      early: r.early,
      dated: r.dated,
      // Omitted entirely (not 0) when the rate is unknowable — every one of that
      // reason's exits is undated. tooltipRatioKey drops its line for a
      // non-number, which is the honest render; a "0%" would assert a clean
      // early-attrition rate, the same false-good the null exists to avoid.
      // Unreachable through the filter above (pct null ⇒ dated 0 ⇒ early 0),
      // but the mapping stays honest so a future filter change can't resurrect it.
      ...(r.pct == null ? {} : { earlyPct: Math.round(r.pct) }),
    }))
  const earlyReasonSeries: BarSeries[] = [
    { dataKey: 'early', label: `Left under ${EARLY_EXIT_DAYS} days`, color: 'hsl(var(--chart-4))' },
  ]

  const boardRows: HealthBarChartRow[] = leaderboard.map(l => ({
    crew: l.detachment, avg: Number(l.avgYears.toFixed(1)), guards: l.crewSize,
  }))
  const boardSeries: BarSeries[] = [{ dataKey: 'avg', label: 'Avg yrs/guard', color: 'hsl(var(--chart-2))' }]

  const loserRows: HealthBarChartRow[] = losers.map(l => ({
    crew: l.detachment, years: Number(l.yearsLost.toFixed(1)), guards: l.count,
  }))
  const loserSeries: BarSeries[] = [{ dataKey: 'years', label: 'Years lost', color: 'hsl(var(--chart-1))' }]
  const guardCountTooltip = { key: 'guards', noun: 'guard' }

  const gUnit = groupBy === 'client' ? 'clients' : 'crews'

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <ChartPanel
          title="Experience distribution"
          subtitle={comparing && thenBands
            ? 'Guards per experience band — roster then vs now (within Eagle Watch)'
            : 'Guards per experience band (current workforce) — click a bar to open that band in the Employees list'}
        >
          <div className="mb-1 flex justify-end">
            <Link
              href={compareToggleHref}
              aria-pressed={comparing}
              className={cn(buttonVariants({ variant: comparing ? 'default' : 'outline', size: 'sm' }), 'inline-flex items-center', TAP_LG)}
            >
              Compare to 6 months ago
            </Link>
          </div>
          <HealthBarChart
            rows={bandRows} xKey="band" series={bandSeries} height={200} mobileHeight={256}
            barColors={comparing && thenBands ? undefined : bandColors}
            rowHrefs={bandHrefs}
            linkSeriesKeys={comparing && thenBands ? ['now'] : undefined}
            referenceLine={medianLabel ?? undefined}
          />
          {comparing && thenBands && (
            <p className="mt-1.5 text-xs leading-snug text-muted-foreground">
              &ldquo;Then&rdquo; is reconstructed from employment records as of {thenDate} and includes
              guards who have since left. Guards whose exit predates exit tracking (bulk-encoded
              {' '}{monthTick(EXIT_TRACKING_START_MONTH)}) are excluded, so earlier snapshots slightly
              undercount. EW tenure only.
            </p>
          )}
          {comparing && !thenBands && (
            <p className="mt-1.5 text-xs leading-snug text-warning-fg">
              Comparison unavailable right now — showing the current distribution only.
            </p>
          )}
        </ChartPanel>
        <ChartPanel title="Gained vs Lost — 12 months" subtitle="Monthly experience-years (gained up, lost down) + net line">
          <ExperienceTrendChart rows={trend} height={200} undatedExitCount={undatedExitCount} />
        </ChartPanel>
        <ChartPanel
          title="Lost by exit reason"
          subtitle="Experience-years lost per terminal reason (window) — click a bar to list those leavers below; hover for the guard count and years each"
        >
          <HealthBarChart
            rows={reasonRows} xKey="reason" series={reasonSeries} height={200} mobileHeight={256}
            tooltipCountKey={guardCountTooltip}
            tooltipRatioKey={{ key: 'avgYears', label: 'Avg per guard', suffix: ' yrs' }}
            rowHrefs={reasonHrefs}
          />
          {/* A near-zero Back-out bar is by design, not missing data: the
              back-out itself adds no service. Said out loud because the bar
              used to carry their paperwork-span years. NOT phrased as "no
              experience leaves with them": a reapplied guard whose earlier
              stint was real keeps those years in this bar (measured live: 4
              guards, 10.7 yrs — one alone 6.2), and an absolute claim would
              contradict the drilled table's own Total-yrs-lost column. */}
          {reasons.some(r => r.reason === 'backout') && (
            <p className="mt-1.5 text-xs leading-snug text-muted-foreground">
              Back-outs sit near zero years by design — the back-out itself adds no service, so any
              years under this bar are a reapplied guard&rsquo;s earlier real stints (their head-count
              still shows on hover and in the Lost table).
            </p>
          )}
          {/* Lists EVERY filter narrowing the Lost table, not just this panel's
              own. The `?tenure=` and `?returned=` drills (Early-exits /
              Boomerang KPIs) compose with `?reason=`, so naming only the reason
              would assert one filter while several are applied — and this note
              sits under the very chart whose bar counts would then disagree
              with the table. */}
          {(reasonFilter || tenureFilter || returnedFilter || subReasonFilter) && (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-snug text-muted-foreground">
              <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">
                Lost table: {[reasonFilter, subReasonFilter, tenureFilter, returnedFilter].filter(Boolean).join(' + ')} only
              </span>
              {reasonFilter && (
                <Link href={clearReasonHref} className={PANEL_ACTION_LINK}>Show all reasons</Link>
              )}
              {subReasonFilter && (
                <Link href={clearSubReasonHref} className={PANEL_ACTION_LINK}>Show all sub-reasons</Link>
              )}
              {tenureFilter && (
                <Link href={clearTenureHref} className={PANEL_ACTION_LINK}>Show all tenures</Link>
              )}
              {returnedFilter && (
                <Link href={clearReturnedHref} className={PANEL_ACTION_LINK}>Show all return statuses</Link>
              )}
            </p>
          )}

          {/* Sub-reason breakdown ("Why they left") — the D5 layer under the
              coarse reasons above. Captured exits only; a table (not bars)
              because counts start near zero while the field ramps up, and a
              near-zero bar chart reads as noise. The empty state explains
              WHERE the data comes from rather than pretending nothing left. */}
          <details open={Boolean(subReasonFilter)} className="group mt-3 border-t border-border pt-3">
            <summary
              className={cn(
                TAP_LG,
                'flex cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-foreground [&::-webkit-details-marker]:hidden',
              )}
            >
              <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
              Why they left — sub-reasons
            </summary>
            {subReasons.length > 0 && (
              <div className="mb-1.5 flex justify-end">
                <a
                  href={subReasonExportHref} download
                  className={cn(PANEL_ACTION_LINK, 'shrink-0 gap-1')}
                  aria-label="Export sub-reason breakdown CSV"
                >
                  <Download className="size-3.5" aria-hidden />CSV
                </a>
              </div>
            )}
            {subReasons.length === 0
              ? (
                <p className="text-xs leading-snug text-muted-foreground">
                  No exit sub-reasons captured in this window yet. New Resignation / Dismissal /
                  Back-Out filings record one on the movement form (from Aug 2026), and it can be
                  added after the exit interview from the movement&rsquo;s detail page — including
                  for AWOL (Permanent) rows.{' '}
                  <Link
                    href="/dashboard/admin/human-resources/experience/subreason-worklist"
                    className={PANEL_ACTION_LINK}
                  >
                    Open the capture worklist →
                  </Link>
                </p>
              )
              : (
                <>
                  <div className="-mx-1 overflow-x-auto px-1">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-xs text-muted-foreground">
                          <th className="py-1 pr-2 font-medium">Sub-reason</th>
                          <th className="py-1 px-2 text-right font-medium">Guards</th>
                          <th className="py-1 pl-2 text-right font-medium">Years lost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {subReasons.map(r => (
                          <tr key={r.subReason} className="border-b border-border last:border-0">
                            <td className="py-1 pr-2">
                              {subReasonHrefs[r.subReason]
                                ? (
                                  <Link href={subReasonHrefs[r.subReason]} className={cn(TAP_LG, 'inline-flex items-center text-link hover:underline')}>
                                    {exitSubReasonLabel(r.subReason)}
                                  </Link>
                                )
                                : exitSubReasonLabel(r.subReason)}
                            </td>
                            <td className="py-1 px-2 text-right tabular-nums">{r.count.toLocaleString('en-US')}</td>
                            <td className="py-1 pl-2 text-right tabular-nums">{r.years.toFixed(1)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {/* Coverage, not a bucket: most historical exits predate the
                      field, and a "Not captured" row inside the table would
                      dwarf and discredit the real taxonomy. */}
                  {subReasonNotCaptured > 0 && (
                    <p className="mt-1 text-xs leading-snug text-muted-foreground">
                      Not captured on {subReasonNotCaptured.toLocaleString('en-US')} of the window&rsquo;s
                      exits (filed before the field existed, or pending the exit interview).{' '}
                      <Link
                        href="/dashboard/admin/human-resources/experience/subreason-worklist"
                        className={PANEL_ACTION_LINK}
                      >
                        Chase them →
                      </Link>
                    </p>
                  )}
                </>
              )}

            {/* Concentration lens — only under an active sub-reason drill:
                "pay" clustering at one client is a rate problem, at one site a
                posting problem, so both rollups render side by side. Unit
                links re-scope the whole page (leaderboard-drill semantics). */}
            {subReasonFocus && (
              <div className="mt-3 border-t border-border pt-3">
                <h3 className="mb-1.5 text-xs font-semibold text-foreground">
                  Where &ldquo;{subReasonFocus.label}&rdquo; concentrates
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {([
                    ['By detachment', subReasonFocus.byDetachment],
                    ['By client', subReasonFocus.byClient],
                  ] as const).map(([heading, rows]) => (
                    <div key={heading}>
                      <p className="mb-1 text-xs font-medium text-muted-foreground">{heading}</p>
                      <ul className="space-y-0.5 text-sm">
                        {rows.map(r => (
                          <li key={r.id} className="flex min-w-0 items-baseline justify-between gap-2">
                            {r.href
                              ? <Link href={r.href} className={cn(TAP_LG, 'inline-flex min-w-0 items-center break-words text-link hover:underline')}>{r.label}</Link>
                              : <span className="min-w-0 break-words text-foreground">{r.label}</span>}
                            <span className="shrink-0 tabular-nums text-muted-foreground">{r.count.toLocaleString('en-US')}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </details>
        </ChartPanel>
        <ChartPanel
          title="Exit timing"
          subtitle="Median tenure at exit per month (12 months) — lower = leaving earlier"
          action={
            <a href={exitTimingExportHref} download className={cn(PANEL_ACTION_BTN, 'self-start sm:shrink-0')}>
              <Download className="size-3.5" aria-hidden />Export
            </a>
          }
        >
          <ExperienceExitTimingChart rows={exitTiming} height={200} />
        </ChartPanel>
        <ChartPanel
          title="Cohort retention by hire year"
          subtitle={`% of each hire-year cohort still active today · hire year = current-stint start (rehires count in their rehire year)${unitFiltered ? ' · All Eagle Watch (not affected by the unit filter)' : ''}`}
        >
          <CohortRetentionChart rows={cohortRows} height={200} />
        </ChartPanel>
        <ChartPanel title={`Most-experienced ${gUnit}`} subtitle={(groupBy === 'client' ? 'Avg years per guard, by client (min crew size 3)' : 'Avg years per guard (min crew size 3)') + ' — click a row to focus it'}>
          {boardRows.length > 0
            ? <HealthBarChart rows={boardRows} xKey="crew" series={boardSeries} layout="vertical" categoryWidth={150} height={Math.max(160, boardRows.length * 28)} rowHrefs={boardHrefs} tooltipCountKey={guardCountTooltip} />
            : <p className="text-sm text-muted-foreground">No crews meet the minimum size.</p>}
        </ChartPanel>
        <ChartPanel title="Biggest experience losers" subtitle={`Experience-years lost per ${groupBy === 'client' ? 'client' : 'detachment'} (window) — click a row to focus it`}>
          {loserRows.length > 0
            ? <HealthBarChart rows={loserRows} xKey="crew" series={loserSeries} layout="vertical" categoryWidth={150} height={Math.max(160, loserRows.length * 28)} rowHrefs={loserHrefs} tooltipCountKey={guardCountTooltip} />
            : <p className="text-sm text-muted-foreground">No losses in this window.</p>}
        </ChartPanel>
      </div>
      {/* Server-rendered native disclosure: content stays in the DOM, no client JS.
          Opens by default under the two drills these panels feed (`?tenure=`,
          `?returned=`) so a drilled reader is never left with a closed group and
          no panel explaining the Lost table below. */}
      <details open={Boolean(tenureFilter || returnedFilter)} className="group rounded-lg border bg-card">
        <summary
          className={cn(
            TAP_LG,
            'flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden',
          )}
        >
          <span className="flex min-w-0 items-center gap-2 text-base font-semibold">
            <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
            Early exits and who comes back
          </span>
          <span className="hidden text-right text-xs text-muted-foreground sm:block">
            Early exits by reason · Who comes back, by exit reason
          </span>
        </summary>
        <div className="grid grid-cols-1 gap-4 border-t p-4 lg:grid-cols-2">
          <ChartPanel
            title="Early exits by reason"
            subtitle={`Guards who left inside their first ${EARLY_EXIT_DAYS} days, by reason (12 months, not the page window) — click a bar to list them; hover for that reason's early-exit rate`}
            action={
              // `flex-wrap`, not `shrink-0`: three controls in one unshrinkable
              // row is 354px of content, which ran off a 390px screen with the
              // CSV button entirely outside the panel.
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:shrink-0">
                {/* The AWOL slice of this chart gets its own concentration
                    analysis (which sites/clients/hire cohorts the early AWOLs
                    cluster in) — always linked, company-wide like the chart. */}
                <Link
                  href="/dashboard/admin/human-resources/experience/awol-90d"
                  className={PANEL_ACTION_LINK}
                >
                  AWOL deep-dive
                </Link>
                {/* The deep-dive's forward-looking companion: who is inside
                    their first 90 days right now, at the sites it flags. */}
                <Link
                  href="/dashboard/admin/human-resources/experience/retention-worklist"
                  className={PANEL_ACTION_LINK}
                >
                  Retention worklist
                </Link>
                <a href={earlyReasonExportHref} download className={PANEL_ACTION_BTN}>
                  <Download className="size-3.5" aria-hidden />CSV
                </a>
              </span>
            }
          >
            {/* Two distinct empty states: nobody left at all, versus people left
                but none of them early. Collapsing them would report a genuinely
                good result as missing data. */}
            {earlyReasonRows.length === 0
              ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {earlyByReason.length === 0
                    ? 'No exits in the last 12 months.'
                    : `No guard left within their first ${EARLY_EXIT_DAYS} days in the last 12 months.`}
                </p>
              )
              : (
                <HealthBarChart
                  rows={earlyReasonRows} xKey="reason" series={earlyReasonSeries} height={200} mobileHeight={256}
                  tooltipCountKey={{ key: 'dated', noun: 'dated exit' }}
                  tooltipRatioKey={{ key: 'earlyPct', label: 'Early-exit rate', suffix: '%' }}
                  rowHrefs={earlyReasonHrefs}
                />
              )}
            <p className="mt-1.5 text-xs leading-snug text-muted-foreground">
              Rate is of that reason&rsquo;s <em>dated</em> exits — exits with no recorded stint start
              can&rsquo;t be placed in a tenure bucket and are excluded from both sides.
              {earlyBackouts > 0 && (
                <>
                  {' '}Back-outs ({earlyBackouts.toLocaleString('en-US')} in this window) are excluded
                  entirely: a back-out never reported for duty, so &ldquo;left early&rdquo; doesn&rsquo;t
                  describe them — every count here is a guard who actually served.
                </>
              )}
              {' '}An AWOL or dismissal rate climbing here is a screening or onboarding problem, a
              resignation rate climbing here is a pay or posting problem.
            </p>
          </ChartPanel>
          <ChartPanel
            title="Who comes back, by exit reason"
            subtitle="Leavers rehired within 6 months, split by how they left (12 months, not the page window) — a linked reason lists its returners"
            action={
              <a href={boomerangReasonExportHref} download className={cn(PANEL_ACTION_BTN, 'self-start sm:shrink-0')}>
                <Download className="size-3.5" aria-hidden />CSV
              </a>
            }
          >
            {/* A TABLE, not bars: live return counts are 0–2 per reason, and a bar
                chart of near-zero values reads as noise while its y-scale
                amplifies single-guard differences. The table keeps the matured
                denominator and the still-open recent slice side by side, which is
                the honesty the KPI tile's censoring rule requires. */}
            {boomerangByReason.length === 0
              ? <p className="py-8 text-center text-sm text-muted-foreground">No exits in the last 12 months.</p>
              : (
                // Deliberately NO `min-w` floor. Five numeric columns DO fit
                // 324px once the headers are allowed to wrap; forcing a floor so
                // the wrapper scrolls trades "cramped but complete at a glance"
                // for "two of five columns visible and no cue the rest exist",
                // which is the worse phone read. The wrapper stays as a genuine
                // overflow backstop for a longer future label.
                <div className="-mx-1 overflow-x-auto px-1">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="py-1.5 pr-2 font-medium">Reason</th>
                        <th className="py-1.5 px-2 text-right font-medium">Exits ≥6 mo old</th>
                        <th className="py-1.5 px-2 text-right font-medium">Back ≤6 mo</th>
                        <th className="py-1.5 px-2 text-right font-medium">Rate</th>
                        <th className="py-1.5 pl-2 text-right font-medium">Too recent (back already)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {boomerangByReason.map(r => (
                        <tr key={r.reason} className="border-b border-border last:border-0">
                          <td className="py-1.5 pr-2">
                            {boomerangReasonHrefs[r.reason]
                              ? (
                                <Link href={boomerangReasonHrefs[r.reason]} className={cn(TAP_LG, 'inline-flex items-center text-link hover:underline')}>
                                  {exitReasonLabel(r.reason)}
                                </Link>
                              )
                              : exitReasonLabel(r.reason)}
                          </td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{r.matured.toLocaleString('en-US')}</td>
                          <td className={cn('py-1.5 px-2 text-right tabular-nums', r.returned > 0 && 'font-semibold text-success-fg')}>
                            {r.returned.toLocaleString('en-US')}
                          </td>
                          {/* '—', not 0%, when no exit of this reason is old enough to judge. */}
                          <td className="py-1.5 px-2 text-right tabular-nums">{r.pct == null ? '—' : `${r.pct.toFixed(1)}%`}</td>
                          <td className="py-1.5 pl-2 text-right tabular-nums text-muted-foreground">
                            {r.recent.toLocaleString('en-US')}
                            {r.recentReturned > 0 && <span className="font-semibold text-success-fg"> ({r.recentReturned.toLocaleString('en-US')})</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            <p className="mt-1.5 text-xs leading-snug text-muted-foreground">
              Rate is judged on exits at least 6 months old — a newer exit may still turn into a return,
              so it sits in the last column until its window closes. An AWOL who comes back is not just a
              rehire: their profile carries the &ldquo;rehired after AWOL&rdquo; clearance marker and the
              prior case history. Deceased showing zero returns is the math working, not a data gap.
              {boomerangBackouts > 0 && (
                <>
                  {' '}Back-outs ({boomerangBackouts.toLocaleString('en-US')} in this window) are
                  excluded: a back-out never started, so a later stint is a first hire, not a return.
                </>
              )}
            </p>

            {/* D5 enrichment: the same split by exit SUB-reason, once any exit
                carries one — "do the pay-dispute leavers come back?" Rendered
                only with data: an always-on empty second table would be noise
                while the field ramps up. */}
            {boomerangBySubReason.length > 0 && (
              <div className="mt-3 border-t border-border pt-3">
                <div className="mb-1.5 flex items-center justify-between gap-3">
                  <h3 className="text-xs font-semibold text-foreground">By sub-reason (captured exits only)</h3>
                  <a
                    href={boomerangSubReasonExportHref} download
                    className={cn(PANEL_ACTION_LINK, 'shrink-0 gap-1')}
                    aria-label="Export boomerang by-sub-reason CSV"
                  >
                    <Download className="size-3.5" aria-hidden />CSV
                  </a>
                </div>
                {/* Same no-floor reasoning as its sibling above. */}
                <div className="-mx-1 overflow-x-auto px-1">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="py-1 pr-2 font-medium">Sub-reason</th>
                        <th className="py-1 px-2 text-right font-medium">Exits ≥6 mo old</th>
                        <th className="py-1 px-2 text-right font-medium">Back ≤6 mo</th>
                        <th className="py-1 px-2 text-right font-medium">Rate</th>
                        <th className="py-1 pl-2 text-right font-medium">Too recent (back already)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {boomerangBySubReason.map(r => (
                        <tr key={r.subReason} className="border-b border-border last:border-0">
                          <td className="py-1 pr-2">
                            {boomerangSubReasonHrefs[r.subReason]
                              ? (
                                <Link href={boomerangSubReasonHrefs[r.subReason]} className={cn(TAP_LG, 'inline-flex items-center text-link hover:underline')}>
                                  {exitSubReasonLabel(r.subReason)}
                                </Link>
                              )
                              : exitSubReasonLabel(r.subReason)}
                          </td>
                          <td className="py-1 px-2 text-right tabular-nums">{r.matured.toLocaleString('en-US')}</td>
                          <td className={cn('py-1 px-2 text-right tabular-nums', r.returned > 0 && 'font-semibold text-success-fg')}>
                            {r.returned.toLocaleString('en-US')}
                          </td>
                          <td className="py-1 px-2 text-right tabular-nums">{r.pct == null ? '—' : `${r.pct.toFixed(1)}%`}</td>
                          <td className="py-1 pl-2 text-right tabular-nums text-muted-foreground">
                            {r.recent.toLocaleString('en-US')}
                            {r.recentReturned > 0 && <span className="font-semibold text-success-fg"> ({r.recentReturned.toLocaleString('en-US')})</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </ChartPanel>
        </div>
      </details>
    </div>
  )
}
