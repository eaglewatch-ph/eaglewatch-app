// app/dashboard/admin/human-resources/experience/ExperienceKpis.tsx
import Link from 'next/link'
import { cn } from '@/lib/utils'
// `TAP_LG` — this page's layout switches at `lg` (the KPI strip goes
// `grid-cols-2 → lg:grid-cols-6`), matching ExperienceFilterBar.tsx's own
// choice for the same page. See lib/ui/tap-target.ts.
import { TAP_LG } from '@/lib/ui/tap-target'
import { sparklineSegments } from '@/lib/experience/sparkline'
import { accrualYearsPerMonth } from '@/lib/experience/accrual'
import { EARLY_EXIT_DAYS, MID_EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { InteractiveSparkline } from './InteractiveSparkline'
import { MetricHint } from '@/components/ui/MetricHint'
import type { SparkKind, SparkPoint } from './spark-types'
import type { BoomerangKpi, EarlyAttritionKpi, FlowKpis, StockKpis } from '@/lib/experience/types'

function fmt(n: number, digits = 1): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtCount(n: number): string {
  return n.toLocaleString('en-US')
}
/** Signed years readout that never renders "+0.0"/"-0.0". */
function signedYears(n: number): string {
  if (Math.abs(n) < 0.05) return '0.0 yrs'
  return `${n > 0 ? '+' : '−'}${fmt(Math.abs(n))} yrs`
}

const SPARK_W = 100
const SPARK_H = 24
/** Row-1 (stock) sparkline colour. One neutral stroke across the four
 *  headline stock tiles because they are four readings of the SAME thing —
 *  the workforce as it stands — where the flow row's colours carry meaning
 *  (green gained / red lost). The two row-1 tiles that DO carry a tone
 *  (New hires, Experience at risk) override it. */
const STOCK_STROKE = 'hsl(var(--foreground))'

type TileProps = {
  value: string; label: string; sublabel?: string
  tone?: 'neutral' | 'good' | 'bad' | 'amber'
  links?: { label: string; href: string }[]
  /** Per-month series, month-labelled — a point can legitimately have NO
   *  value (e.g. boomerang rate before a cohort matures), drawn as a break
   *  rather than a false zero. Powers both the static geometry below and
   *  InteractiveSparkline's hover tooltip / expand dialog. */
  sparkPoints?: SparkPoint[]
  sparkStroke?: string
  /** Required alongside sparkPoints — how the hover/expand readout formats
   *  a raw value (see spark-format.ts). */
  sparkKind?: SparkKind
  sparkCaption?: string
  /** Passed through to the expand dialog when the series' SHAPE needs a
   *  caveat (see InteractiveSparkline's `note`). */
  sparkNote?: string
  /** CSV of the plotted months, offered in the expand dialog's footer. */
  sparkExportHref?: string
  /** Show the "how this month moved" reconciliation under the expand dialog's
   *  chart. Total experience only — it is the tile whose slope the split
   *  explains, and the data behind it costs 13 whole-roster RPC calls. */
  sparkReconcile?: boolean
  className?: string; valueClassName?: string
} & (
  // A whole-tile `href` is mutually exclusive with `links`, `sparkPoints` AND
  // `hint`: a tile with two destinations can't also be one big link (nesting
  // <a> inside <a> is invalid HTML), and neither can one whose sparkline or
  // hint trigger is itself a <button> — a button inside an anchor is the same
  // violation, and the anchor swallows the click that would open the expand
  // dialog / popover. Such a tile puts named links in its footer instead.
  // Expressed as a union so the rule is a compile error, not a comment.
  | { href?: never; hint?: string[] }
  | { href: string; hint?: never }
)

function Tile({
  value, label, sublabel, tone = 'neutral', href, links, hint, sparkPoints, sparkStroke, sparkKind,
  sparkCaption = '12 mo', sparkNote, sparkExportHref, sparkReconcile, className, valueClassName,
}: TileProps) {
  const toneClass =
    tone === 'good' ? 'text-emerald-600' : tone === 'bad' ? 'text-red-600'
    : tone === 'amber' ? 'text-amber-600' : 'text-gray-900'
  // Geometry is resolved HERE, not inside the sparkline, so the caption is
  // gated on "something will actually be drawn" rather than on the prop
  // being present. An all-null series (a detachment with no dated exits in
  // the window) draws nothing, and gating on the prop would leave a stray
  // "12 MO" label floating under empty space. sparklineSegments degrades to
  // one continuous segment when every point is non-null, so this one check
  // covers both dense (net/gained/lost) and gappy (early/boomerang) series.
  const sparkGeom = sparkStroke && sparkPoints
    ? sparklineSegments(sparkPoints.map(p => p.value), SPARK_W, SPARK_H)
    : null
  const hasSpark = Boolean(sparkGeom && (sparkGeom.segments.length > 0 || sparkGeom.dots.length > 0))
  // Matches the sibling KPI-card pattern (components/admin/manhour/ManhourKpiStrip.tsx):
  // border-gray-200, hover:border-indigo-400 + hover:shadow-sm on linked tiles,
  // focus-visible ring for keyboard nav, "View →" affordance so a linked tile
  // is visually distinct from the static ones.
  const inner = (
    <div className={cn(
      'flex h-full flex-col gap-1 rounded-lg border border-gray-200 bg-white p-4',
      href && 'transition hover:border-indigo-400 hover:shadow-sm',
      className,
    )}>
      {/* `text-xl` below `sm`. In the two-column phone grid a tile is ~173px
          wide (141px of content), and "5,238.0 yrs" at `text-3xl` is ~179px —
          the page's single biggest number wrapped onto a second line and made
          that tile taller than the one beside it. `sm:` restores the original
          size everywhere the grid isn't two-up. */}
      <span className={cn('text-xl font-bold tabular-nums sm:text-3xl', toneClass, valueClassName)}>{value}</span>
      {/* The hint trigger flows INSIDE the label's text run rather than in a
          flex row beside it: these labels wrap in a 1/6-width column, and a
          flex sibling would either centre the ⓘ against a two-line label or
          pin it to the first line's top edge. */}
      <span className="text-sm font-medium text-gray-800">
        {label}
        {hint && <MetricHint label={label} paragraphs={hint} />}
      </span>
      {sublabel && <span className="text-xs text-gray-500">{sublabel}</span>}
      {/* The caption is passed IN rather than rendered beside the sparkline:
          it is part of the same tap target now, sharing its row with the
          "Expand" affordance. See InteractiveSparkline. */}
      {hasSpark && sparkPoints && sparkStroke && sparkKind && (
        <div className="mt-auto">
          <InteractiveSparkline points={sparkPoints} stroke={sparkStroke} kind={sparkKind} label={label}
            caption={sparkCaption} note={sparkNote} exportHref={sparkExportHref} reconcile={sparkReconcile} />
        </div>
      )}
      {href && <span className="mt-1 text-xs font-medium text-indigo-600">View →</span>}
      {links && links.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
          {links.map(l => (
            <Link key={l.href} href={l.href}
              className={cn('text-xs font-medium text-indigo-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded inline-flex items-center', TAP_LG)}>
              {l.label} →
            </Link>
          ))}
        </div>
      )}
    </div>
  )
  return href
    ? (
      <Link href={href} className={cn('block h-full rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500', TAP_LG)}>
        {inner}
      </Link>
    )
    : inner
}

export function ExperienceKpis({
  stock, flow, atRiskYears, atRiskHref, trendSpark, stockSpark, hireShare, todayYear, early, earlySpark, earlyLinks,
  boomerang, boomerangSpark, boomerangLinks, monthlyExitExportHref, trendExportHref,
}: {
  stock: StockKpis; flow: FlowKpis; atRiskYears: number; atRiskHref: string
  trendSpark: { gained: SparkPoint[]; lost: SparkPoint[]; net: SparkPoint[] }
  /**
   * Per-month reconstruction of the row-1 STOCK tiles (get_experience_stock_series
   * — see lib/experience/stock-series.ts). Null when that read failed: the
   * tiles keep their live headline numbers and simply lose their sparklines,
   * rather than the page failing over one supporting series.
   */
  stockSpark: {
    totalYears: SparkPoint[]
    avgYears: SparkPoint[]
    medianYears: SparkPoint[]
    newHirePct: SparkPoint[]
    counted: SparkPoint[]
    atRiskYears: SparkPoint[]
    /** At-risk's caption names where its history starts when the status
     *  ledger doesn't reach back a full 12 months. */
    atRiskCaption: string
    /** One CSV carries all six series (they're one table with six value
     *  columns), so every stock tile's dialog offers the same download. */
    exportHref: string
    /** Set only under the "Include outside" scope, where the headline
     *  numbers count prior-employer years but the reconstruction cannot:
     *  outside experience has no as-of encoding (the same limit
     *  net-change-totals/route.ts documents). Named out loud on the tiles it
     *  affects rather than letting the last point quietly disagree with the
     *  number above it. */
    scopeNote: string | null
  } | null
  hireShare: { pct: number; hires: number; known: number; unknown: number }
  todayYear: string
  /** Early-attrition roll-up over the trailing 12 months (NOT the page window
   *  — see page.tsx). `earlySpark` is its per-month %, null where a month had
   *  no dated exit. */
  early: EarlyAttritionKpi
  earlySpark: SparkPoint[]
  /** One entry per non-empty tenure bucket the tile reports. */
  earlyLinks: { label: string; href: string }[]
  /** Boomerang roll-up, trailing-12-month like `early`. `boomerangSpark` is
   *  its per-exit-month %, null where a month has no matured exits — so the
   *  line stops ~6 months back by construction. */
  boomerang: BoomerangKpi
  boomerangSpark: SparkPoint[]
  /** One entry per non-empty population ("Returned ≤6 mo" / "No return"). */
  boomerangLinks: { label: string; href: string }[]
  /**
   * The monthly exit-profile CSV (`?type=exit-timing`), offered in the Early
   * exits and Boomerang expand dialogs. Both series already live in that one
   * table — same trailing-12 grain, same source rows, zipped by month key —
   * so they share it rather than minting two near-identical exports, exactly
   * as the six stock tiles share theirs.
   */
  monthlyExitExportHref: string
  /**
   * The monthly trend CSV (`?type=trend`), offered in the Net change / Gained /
   * Lost dialogs — the three tiles whose sparklines are one table (gained,
   * lost and their difference, per month), so they share one download the way
   * the stock six and the exit pair already do.
   *
   * It carries the RAW figures, not the outlier-clipped ones these lines are
   * drawn from; `actual` on each SparkPoint is what makes the dialog's readout
   * agree with it. See lib/experience/trend-export.ts.
   */
  trendExportHref: string
}) {
  const netTone = Math.abs(flow.netYears) < 0.05 ? 'neutral' : flow.netYears > 0 ? 'good' : 'bad'
  // Dialog note for a stock tile: its own caveat (if any) plus the scope
  // caveat (if any). Only the YEARS tiles take the scope one — head-counts
  // and the new-hire share read the same under either scope.
  const stockNote = (own?: string) =>
    [own, stockSpark?.scopeNote].filter(Boolean).join(' ') || undefined
  // Accrual — the years the standing roster adds each month just by staying
  // (lib/experience/accrual.ts). It is the term that reconciles row 1 with
  // row 2: it is INSIDE every stock reading and deliberately OUTSIDE the
  // churn flow, and at ~148 yrs/mo against a net churn of ~−40 it is the
  // dominant one, so the two rows read as contradicting each other until it
  // is named. Quoted live rather than hardcoded so it tracks the headcount
  // and the page's own detachment/client filter.
  const accrual = accrualYearsPerMonth(stock.counted)
  const accrualPhrase = accrual == null
    ? null
    : `about ${fmt(accrual, 0)} yrs a month at today's ${fmtCount(stock.counted)} guards`
  const totalHint = [
    'Every year of Eagle Watch service standing on the roster today, added together.',
    accrualPhrase
      ? `It usually climbs even in a bad month, because every guard who stays adds another month of service — ${accrualPhrase} — which normally outweighs what leavers take with them.`
      : 'It counts service accrued by the guards still here, plus what joiners bring in, minus what leavers take out.',
  ]
  const netHint = [
    'Churn only: the service joiners bring in, minus the whole career each leaver takes out. Nothing else.',
    accrualPhrase
      ? `It deliberately leaves out the service the guards who stay accrue just by staying (${accrualPhrase}). That is why Total experience above can rise in the very month this reads as a loss — the two answer different questions.`
      : 'It deliberately leaves out the service the guards who stay accrue just by staying — which is why Total experience above can rise in the very month this reads as a loss.',
  ]
  // Every part of the sublabel is conditional: with no dated exits there is no
  // ratio to explain, and a "0 more at 90–180 days" clause is noise.
  // "Last 12 mo" leads because this tile — unlike Gained/Lost/Net beside it —
  // is NOT scoped to the page window, and in a 1/6-width column the tail of a
  // long sublabel wraps out of easy reading order.
  // Back-outs sit outside both sides of the ratio (they never started — see
  // lib/experience/early-attrition.ts) and are named so the exclusion is
  // visible rather than silent.
  const earlySub = early.dated === 0
    ? `Last 12 mo · no dated exits${early.undated > 0 ? ` · ${fmtCount(early.undated)} undated` : ''}${
        early.backouts > 0 ? ` · ${fmtCount(early.backouts)} back-outs excluded` : ''}`
    : [
        `Last 12 mo · ${fmtCount(early.early)} of ${fmtCount(early.dated)} dated exits`,
        early.midEarly > 0 ? `${fmtCount(early.midEarly)} more at ${EARLY_EXIT_DAYS}–${MID_EARLY_EXIT_DAYS} days` : null,
        early.undated > 0 ? `${fmtCount(early.undated)} undated` : null,
        early.backouts > 0 ? `${fmtCount(early.backouts)} back-outs excluded (never started)` : null,
      ].filter(Boolean).join(' · ')
  // Boomerang sublabel: the rate is judged over matured exits only (≥6 mo
  // old), so the recent slice — where a return may still happen — is named
  // rather than silently absorbed, with its already-back count alongside
  // (that subset enters the rate as its exits mature).
  const boomerangSub = boomerang.matured === 0
    ? `Last 12 mo · no exits ≥6 mo old yet${
        boomerang.recentReturned > 0 ? ` · ${fmtCount(boomerang.recentReturned)} recent already back` : ''}`
    : [
        `Last 12 mo · ${fmtCount(boomerang.returned)} of ${fmtCount(boomerang.matured)} exits ≥6 mo old`,
        boomerang.recent > 0
          ? `${fmtCount(boomerang.recent)} too recent${
              boomerang.recentReturned > 0 ? ` (${fmtCount(boomerang.recentReturned)} already back)` : ''}`
          : null,
        // Back-outs never started, so a later stint is a first hire, not a
        // return — named so the exclusion is visible rather than silent.
        boomerang.backouts > 0 ? `${fmtCount(boomerang.backouts)} back-outs excluded` : null,
      ].filter(Boolean).join(' · ')
  return (
    <div className="space-y-3">
      {/* Row 1 — stock. These are the workforce as it STANDS at a moment, not
          a change over a window, so their sparklines are genuine month-end
          reconstructions of the whole roster (get_experience_stock_series),
          NOT the flow series re-cut — deriving a stock line by accumulating
          gained-minus-lost would drift from the real figure and disagree with
          the headline above it. "Experience at risk" lives in this row for the
          same reason: it measures years sitting in leave/AWOL statuses today. */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
        <Tile value={`${fmt(stock.totalYears)} yrs`} label="Total experience"
          sublabel={`${fmtCount(stock.counted)} guards counted`}
          hint={totalHint}
          sparkPoints={stockSpark?.totalYears} sparkStroke={STOCK_STROKE} sparkKind="years"
          sparkNote={stockNote(accrualPhrase
            ? `Rises month to month on accrual alone (${accrualPhrase}), before any joiner or leaver is counted.`
            : undefined)}
          sparkReconcile
          sparkExportHref={stockSpark?.exportHref} />
        <Tile value={`${fmt(stock.avgYears)} yrs`} label="Average per guard"
          hint={[
            'Total experience divided by the guards counted beside it.',
            'Guards with no start date on file sit outside both sides of the division — they are reported as “unknown”, never counted as zero years.',
          ]}
          sparkPoints={stockSpark?.avgYears} sparkStroke={STOCK_STROKE} sparkKind="years"
          sparkNote={stockNote()} sparkExportHref={stockSpark?.exportHref} />
        <Tile value={`${fmt(stock.medianYears)} yrs`} label="Median per guard"
          hint={[
            'The midpoint: half the roster has served longer than this, half shorter.',
            'It sits below the average because a small number of very long-serving guards pull the average up — for “what does a typical guard look like”, read this one.',
          ]}
          sparkPoints={stockSpark?.medianYears} sparkStroke={STOCK_STROKE} sparkKind="years"
          sparkNote={stockNote()} sparkExportHref={stockSpark?.exportHref} />
        {/* New hires is a YEAR-TO-DATE share, so its history sawtooths: every
            January the numerator restarts and the line drops to near zero.
            That IS this KPI measured historically (the alternative — a
            rolling-12-month share — would disagree with the headline number
            above it), so the caption and the dialog note say so out loud
            rather than leaving the January cliff to be read as a collapse. */}
        <Tile
          value={`${fmt(hireShare.pct, 0)}%`}
          label="New hires"
          sublabel={`${fmtCount(hireShare.hires)} of ${fmtCount(hireShare.known)} active guards hired in ${todayYear}${hireShare.unknown > 0 ? ` · ${fmtCount(hireShare.unknown)} unknown` : ''}`}
          hint={[
            `The share of today's roster that joined during ${todayYear}.`,
            'Year to date, not a rolling twelve months — so the figure restarts every January, and the 12-month line below drops each New Year by design rather than because hiring collapsed.',
          ]}
          sparkPoints={stockSpark?.newHirePct} sparkStroke="hsl(var(--chart-2))" sparkKind="percent0"
          sparkCaption="12 mo · year to date"
          sparkNote="Each point is that month-end's year-to-date share, so the line restarts every January."
          sparkExportHref={stockSpark?.exportHref}
        />
        <Tile value={fmtCount(stock.counted)} label="Guards counted"
          sublabel={stock.unknown > 0 ? `${fmtCount(stock.unknown)} unknown` : undefined}
          hint={[
            'Guards on the roster whose length of service can actually be measured — the population every other figure in this row is calculated over.',
            'Guards with no start date on file are counted as “unknown” and left out of the maths entirely, rather than being folded in as zero years and dragging the averages down.',
          ]}
          sparkPoints={stockSpark?.counted} sparkStroke={STOCK_STROKE} sparkKind="count"
          sparkExportHref={stockSpark?.exportHref} />
        {/* `links`, not a whole-tile `href`: the sparkline is a <button>, and
            a button inside an anchor is invalid HTML whose click the anchor
            would swallow (same rule the two-destination tiles below follow). */}
        <Tile value={`${fmt(atRiskYears)} yrs`} label="Experience at risk" tone="amber"
          sublabel="in leave / AWOL / under investigation / suspended"
          hint={[
            'Years of service belonging to guards who are currently off post — on leave, AWOL, under investigation or suspended.',
            'Not lost, and already inside Total experience: this is the slice that would walk out if these guards never come back.',
          ]}
          links={[{ label: 'View', href: atRiskHref }]}
          sparkPoints={stockSpark?.atRiskYears} sparkStroke="hsl(var(--chart-4))" sparkKind="years"
          sparkCaption={stockSpark?.atRiskCaption ?? '12 mo'}
          sparkNote={stockNote('Reconstructed from the employee status ledger, which only starts partway through this window — earlier months are left blank rather than guessed.')}
          sparkExportHref={stockSpark?.exportHref}
        />
      </div>
      {/* Row 2 — flow, Net as the hero: "are we net gaining or bleeding
          experience?" is the row's headline question. 6-col grid: Net spans 2,
          the four supporting tiles get 1 each. Tone follows the same 0.05
          display threshold as signedYears — a colored tile reading "0.0 yrs"
          is a signal where there is none. */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
        {/* "…from churn", not a bare "Net change": beside a Total-experience
            tile that climbs, an unqualified "Net change: −49.9 yrs" reads as
            "our total experience fell", which is the opposite of what the
            row above shows. The qualifier names the scope on sight; the ⓘ
            carries the why. */}
        <Tile value={signedYears(flow.netYears)} label="Net change from churn"
          tone={netTone}
          className={cn(
            'col-span-2 border-l-4',
            netTone === 'good' ? 'border-l-emerald-500' : netTone === 'bad' ? 'border-l-red-500' : 'border-l-gray-300',
          )}
          // The hero tile spans both phone columns, so it can afford one step
          // more than its neighbours at every width.
          valueClassName="text-3xl sm:text-4xl"
          sublabel={`${signedYears(flow.gainedYears)} gained − ${fmt(flow.lostYears)} yrs lost`}
          hint={netHint}
          sparkPoints={trendSpark.net} sparkStroke="hsl(var(--foreground))" sparkKind="net"
          sparkNote={accrualPhrase
            ? `Joiners minus leavers only — it excludes the service the standing roster accrues just by staying (${accrualPhrase}), which is why the total below can rise while this line sits under zero.`
            : 'Joiners minus leavers only — it excludes the service the standing roster accrues just by staying, which is why the total below can rise while this line sits under zero.'}
          sparkExportHref={trendExportHref}
        />
        <Tile value={signedYears(flow.gainedYears)} label="Gained"
          tone={flow.gainedYears >= 0.05 ? 'good' : 'neutral'}
          sublabel={`${fmtCount(flow.gainedCount)} guards · ${fmt(flow.rehireSharePct, 0)}% from rehires`}
          hint={[
            'Service that walked IN with this window’s joiners.',
            'A returning guard brings their earlier Eagle Watch years back with them; a first-time hire brings 0.0, and starts accruing from their first day.',
          ]}
          sparkPoints={trendSpark.gained} sparkStroke="hsl(var(--chart-2))" sparkKind="gainedYears"
          sparkExportHref={trendExportHref} />
        <Tile value={signedYears(-flow.lostYears)} label="Lost"
          tone={flow.lostYears >= 0.05 ? 'bad' : 'neutral'}
          sublabel={`${fmtCount(flow.lostCount)} guards`}
          hint={[
            'Service that walked OUT with this window’s leavers.',
            'Each leaver takes their whole Eagle Watch career, not just the months served inside this window — so one long-serving retirement outweighs a dozen first-week quits.',
          ]}
          sparkPoints={trendSpark.lost} sparkStroke="hsl(var(--chart-1))" sparkKind="lostYears"
          sparkExportHref={trendExportHref} />
        {/* Early attrition. Amber, not red-on-a-threshold: "how high is too
            high" has no agreed number here, so the tile flags the metric as
            one to watch and lets the 12-mo trend carry the direction. Unlike
            its row neighbours this one is trailing-12-month, not window-scoped
            — the sublabel says so, and the drill sets the matching window. */}
        <Tile
          value={early.pct == null ? '—' : `${fmt(early.pct, 0)}%`}
          label={`Early exits (< ${EARLY_EXIT_DAYS} days)`}
          tone="amber"
          sublabel={earlySub}
          hint={[
            `Of the guards who left in the last 12 months, the share who lasted under ${EARLY_EXIT_DAYS} days — a screening and onboarding signal rather than an attrition one.`,
            'Back-outs sit outside both sides of the ratio (a back-out never actually started), and exits with no recorded date can’t be timed, so they are counted separately instead of being assumed early.',
            'Trailing 12 months, unlike the tiles beside it — it does not follow the page’s period filter.',
          ]}
          links={earlyLinks}
          sparkPoints={earlySpark} sparkStroke="hsl(var(--chart-4))" sparkKind="percent0" sparkCaption="11 full mo"
          // The chart drops the in-progress month (a part-month rate is noise
          // — see page.tsx) but the CSV keeps it, alongside the `Dated exits`
          // denominator a reader needs to judge it. Say so, or the download
          // looks like it disagrees with the picture above it by one row.
          sparkNote="The download also carries the current, in-progress month, which this chart leaves out — a part-month rate swings on a handful of exits."
          sparkExportHref={monthlyExitExportHref} />
        {/* Boomerang rate. One decimal, unlike its 0-decimal neighbours: the
            live rate is well under 1%, and rounding a real 0.5% to "0%" would
            read as "nobody ever comes back" while the drill link below it
            lists the guards who did. Neutral tone — a returning leaver is
            recovered experience, but a high rate can equally mean a revolving
            door, so the tile doesn't editorialise. The sparkline goes quiet
            ~6 months back: later exits aren't old enough to judge yet. */}
        <Tile
          value={boomerang.pct == null ? '—' : `${fmt(boomerang.pct, 1)}%`}
          label="Boomerang rate (back ≤6 mo)"
          sublabel={boomerangSub}
          hint={[
            'The share of leavers who came back within six months — recovered experience, though a high rate can equally mean a revolving door.',
            'Only exits old enough to be judged count toward it: someone who left last month still has time to return, so they are held out and reported separately until their six months are up.',
            'Back-outs are excluded — they never started, so a later stint is a first hire, not a return.',
          ]}
          links={boomerangLinks}
          sparkPoints={boomerangSpark} sparkStroke="hsl(var(--chart-5))" sparkKind="percent1" sparkCaption="matured mo"
          // Names the gap at the right-hand end before someone reads it as
          // "returns stopped": those months' exits simply aren't 6 months old
          // yet. The CSV blanks the same cells and carries `Returned (window
          // still open)` for the fresher signal.
          sparkNote="Recent months are blank because their exits aren’t 6 months old yet — not because nobody came back."
          sparkExportHref={monthlyExitExportHref} />
      </div>
    </div>
  )
}
