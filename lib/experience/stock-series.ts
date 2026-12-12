// lib/experience/stock-series.ts
// Pure mapping of get_experience_stock_series()'s per-month rows onto the
// six STOCK KPI tiles' sparklines. Dependency-free (client-safe), like the
// rest of lib/experience.
//
// The RPC returns DAYS, not years, so the one DAYS_PER_YEAR conversion in
// experience.ts stays the single place that number lives — a month-end point
// and the live tile above it can never round differently.
import { daysToYears } from './experience'
import { monthEndDate } from './snapshot'
import {
  displayStockDelta, roundToTenth, type DisplayedStockDelta, type StockDelta,
} from './stock-decomposition'

/** One row of the RPC, as PostgREST returns it (snake_case, dates as strings). */
export type StockSeriesRow = {
  as_of: string
  counted: number
  unknown: number
  total_days: number
  avg_days: number | null
  median_days: number | null
  hires: number
  hires_known: number
  /** NULL for months the status ledger cannot answer — see the migration. */
  at_risk_days: number | null
}

/** Structurally the app's SparkPoint (app/…/experience/spark-types.ts); kept
 *  local so lib/ doesn't import from app/. */
export type StockSparkPoint = { month: string; value: number | null }

export type StockSparklines = {
  totalYears: StockSparkPoint[]
  avgYears: StockSparkPoint[]
  medianYears: StockSparkPoint[]
  newHirePct: StockSparkPoint[]
  counted: StockSparkPoint[]
  atRiskYears: StockSparkPoint[]
}

/**
 * Fan one RPC result out into the six per-tile series, aligned to `months`
 * ('YYYY-MM', oldest first — trailing12Months' output) so every tile's
 * sparkline shares one x-axis with the flow tiles below it.
 *
 * Null (a break in the line, never a plotted zero) means "this month has no
 * answer", and each metric has its own reason for that:
 *   * a month the RPC returned no row for at all (shouldn't happen — the
 *     function emits a row per requested month — but a partial result must
 *     not silently shift the other months' x positions);
 *   * `counted === 0`: nobody on the roster that month, so a total/average/
 *     median over them is undefined, not 0. This is the real case under a
 *     unit filter — a detachment that only opened four months ago has no
 *     earlier roster, and drawing "0.0 yrs" would read as "everyone there
 *     had zero experience";
 *   * `at_risk_days === null`: before the status ledger starts, what a
 *     guard's status USED to be is unknowable (see the migration header).
 * `counted` itself is the exception: a genuine 0 headcount is a fact worth
 * plotting, so only a missing row nulls it.
 */
export function stockSparklines(rows: StockSeriesRow[], months: string[]): StockSparklines {
  const byMonth = new Map(rows.map(r => [r.as_of.slice(0, 7), r]))
  const series = (pick: (r: StockSeriesRow) => number | null): StockSparkPoint[] =>
    months.map(month => {
      const r = byMonth.get(month)
      return { month, value: r ? pick(r) : null }
    })
  return {
    totalYears: series(r => (r.counted === 0 ? null : daysToYears(r.total_days))),
    avgYears: series(r => (r.avg_days == null ? null : daysToYears(r.avg_days))),
    medianYears: series(r => (r.median_days == null ? null : daysToYears(r.median_days))),
    newHirePct: series(r => (r.hires_known === 0 ? null : (r.hires / r.hires_known) * 100)),
    counted: series(r => r.counted),
    atRiskYears: series(r => (r.at_risk_days == null ? null : daysToYears(r.at_risk_days))),
  }
}

/**
 * The same twelve months as a TABLE — one row per month-end with all six
 * metrics side by side, which is how both flat renderings of this series want
 * it (the `?type=stock-series` CSV and the page PDF's monthly block).
 *
 * Derived from `stockSparklines` rather than from the raw RPC rows so a cell
 * can never disagree with the sparkline it sits under — including on which
 * cells are BLANK. `null` here means the same thing it means on the chart:
 * this month has no answer (see the header above), never zero. Consumers must
 * render null as an empty cell, not a 0.
 *
 * `counted`/`unknown` come straight off the RPC row and fall back to 0 for a
 * month it returned nothing for — a head-count of zero is a fact, unlike an
 * average over nobody.
 */
export type StockMonthRow = {
  month: string
  /** The exact date reconstructed — the calendar month-end, or TODAY for the
   *  month still in progress. That, not the month key, is what the numbers
   *  describe, and it is why the last row matches the live headline figures. */
  asOf: string
  counted: number
  unknown: number
  totalYears: number | null
  avgYears: number | null
  medianYears: number | null
  newHirePct: number | null
  atRiskYears: number | null
  /**
   * How Total experience MOVED from the month before, split three ways
   * (lib/experience/stock-decomposition.ts) — the same arithmetic the Net
   * change / Total experience expand dialogs show, so a downloaded table and
   * an on-screen dialog can never tell different stories about the same month.
   *
   * `null` means the split is unavailable, never that nothing moved. Two
   * separate reasons, both of which must render as EMPTY cells rather than
   * zeros: the caller supplied no splits at all (the PDF's monthly block), or
   * this month's predecessor reading failed / predates the ledger, so the
   * movement into it is unknown.
   */
  delta: StockDelta | null
  /**
   * The same split ROUNDED SO IT RECONCILES against the `totalYears` printed
   * on this row and the one above it — what a flat rendering must show, since
   * a reader of a table (or a spreadsheet SUM) checks the identity across
   * printed cells, and independently-rounded parts need not sum to an
   * independently-rounded whole. See `displayStockDelta`.
   *
   * Falls back to targeting the true delta where there is no printed
   * predecessor to reconcile against — the window's first row, whose
   * predecessor reading exists but sits outside the table.
   */
  deltaDisplay: DisplayedStockDelta | null
}

/**
 * @param deltas Optional month → split map (key: 'YYYY-MM', matching `months`).
 *   Omitted entirely by callers that only want the levels — the split needs a
 *   13-reading `get_experience_snapshot` fan-out that the series RPC alone
 *   does not provide, so it is opt-in rather than a silent cost on every
 *   consumer of this table.
 */
export function stockMonthlyRows(
  rows: StockSeriesRow[], months: string[], today: string,
  deltas?: ReadonlyMap<string, StockDelta | null>,
): StockMonthRow[] {
  const byMonth = new Map(rows.map(r => [r.as_of.slice(0, 7), r]))
  const s = stockSparklines(rows, months)
  return months.map((month, i) => {
    const delta = deltas?.get(month) ?? null
    const totalYears = s.totalYears[i].value
    const prevTotal = i > 0 ? s.totalYears[i - 1].value : null
    return {
      month,
      asOf: monthEndDate(month, today),
      counted: byMonth.get(month)?.counted ?? 0,
      unknown: byMonth.get(month)?.unknown ?? 0,
      totalYears,
      avgYears: s.avgYears[i].value,
      medianYears: s.medianYears[i].value,
      newHirePct: s.newHirePct[i].value,
      atRiskYears: s.atRiskYears[i].value,
      delta,
      deltaDisplay: delta == null
        ? null
        : displayStockDelta(
          delta,
          totalYears != null && prevTotal != null
            ? roundToTenth(totalYears) - roundToTenth(prevTotal)
            : undefined,
        ),
    }
  })
}

/**
 * The first month a series can actually answer for, or null when it answers
 * for all of them (or none). Drives the "from Apr '26" caption on a partial
 * series — a sparkline whose left half is deliberately blank needs to say so,
 * or it reads as a rendering bug.
 */
export function firstKnownMonth(points: StockSparkPoint[]): string | null {
  const firstIdx = points.findIndex(p => p.value != null)
  if (firstIdx <= 0) return null
  return points[firstIdx].month
}

/** The two ends of a series that a headline can be written from. */
export type SeriesEndpoints = {
  /** Oldest month with an answer. */
  first: { month: string; value: number } | null
  /** Newest month with an answer — for the stock series this is TODAY's
   *  reading (monthEndDate pins the in-progress month to today), which is why
   *  it can stand in for the live headline figure without a second query. */
  last: { month: string; value: number } | null
  /** last − first. Null when the series has fewer than two known points:
   *  one reading is a level, not a movement, and reporting "+0.0" for it
   *  would invent a flat trend the data never showed. */
  change: number | null
}

/**
 * Reduce a sparkline series to its endpoints + the movement between them.
 *
 * Exists so a compact single-metric panel (the detachment profile's Total
 * experience card) can render "N yrs now, +M over 12 months" from the SAME
 * points it plots — the alternative, reading the live figure from one query
 * and the line from another, is exactly how a headline and the chart under it
 * come to disagree.
 *
 * Nulls are skipped, not treated as zero: a site that only opened four months
 * ago has no earlier roster, so its movement is measured from its first real
 * month and the caller names that month rather than implying a full year.
 */
export function seriesEndpoints(points: StockSparkPoint[]): SeriesEndpoints {
  const known = points.filter((p): p is { month: string; value: number } => p.value != null)
  const first = known[0] ?? null
  const last = known.length > 0 ? known[known.length - 1] : null
  return {
    first,
    last,
    change: known.length >= 2 && first && last ? last.value - first.value : null,
  }
}

/**
 * Everything a compact "Total experience" profile card renders, reduced from
 * one `get_experience_stock_series` result — the headline, who it counts, the
 * movement across the window, and the line itself.
 *
 * Shared rather than inlined per surface because the same card now hangs off
 * two different profiles (a detachment's Deployment tab and a client's), and
 * they are meant to be the SAME measurement at two scopes. Two hand-written
 * reductions of the same RPC is exactly how one of them ends up rounding the
 * headline off a different point than it plots, or captioning a partial series
 * as a full year.
 *
 * Returns null when no month has an answer at all — nobody with a recorded
 * start date was posted in this unit in the whole window. That is deliberately
 * NOT "0.0 yrs", which would claim the guards there have no service; callers
 * render it as an empty state (see stockSparklines' null contract).
 */
export type StockPanelSummary = {
  /** The Total-experience series, oldest month first — plotted as-is. */
  points: StockSparkPoint[]
  /** Today's reading. This is the newest KNOWN point rather than a second
   *  live query, so the headline can never round differently from the line
   *  it sits over (see SeriesEndpoints.last). */
  totalYears: number
  /** Head-counts behind that newest reading. `unknown` are the guards with no
   *  start date on file: they sit outside the total rather than counting as
   *  zero years, so a card showing the headline must say so when it is > 0. */
  counted: number
  unknown: number
  /** last − first, null when fewer than two months have an answer. */
  change: number | null
  /** The month `change` is measured FROM — null exactly when `change` is. */
  changeFrom: string | null
  /** Set only when the series doesn't reach back the full window, for the
   *  "12 mo · from Apr '26" caption. A line whose left half is deliberately
   *  blank reads as a rendering bug without it. */
  partialFrom: string | null
}

export function stockPanelSummary(
  rows: StockSeriesRow[], months: string[],
): StockPanelSummary | null {
  const points = stockSparklines(rows, months).totalYears
  const { first, last, change } = seriesEndpoints(points)
  if (!last) return null
  const latest = rows.find(r => r.as_of.slice(0, 7) === last.month)
  return {
    points,
    totalYears: last.value,
    counted: latest?.counted ?? 0,
    unknown: latest?.unknown ?? 0,
    change,
    changeFrom: change != null && first ? first.month : null,
    partialFrom: firstKnownMonth(points),
  }
}
