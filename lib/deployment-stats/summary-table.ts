// lib/deployment-stats/summary-table.ts
//
// The pure builder behind the Daily Report tab. Turns loaded `StatRow`s + the
// row registry in ./summary-rows into a grid of (row × day) cells.
//
// Client-safe, no React, no supabase — vitest-covered in summary-table.test.ts.
//
// It deliberately does NOT restate the page's era rules. Every term goes
// through the same `buildEraSeries` the charts use, with the same per-metric
// `reliableFrom` and `defaultAggregateFor`, and every cell reads `mergeVal` /
// `sourceLabel`. So the table and the charts can disagree about a number only
// if chart-data.ts itself is wrong.

import type { EraPoint } from './chart-data'
import {
  awaitingByBucket, bucketEraPoints, buildEraSeries, carryEraMeta, enumerateBuckets, eraEstimate, mergeStat,
  setEraEstimate, sourceLabel, ERA_KEYS,
} from './chart-data'
import { bucketLength, round4, type StatValue } from './shape'
import { coverageFor, defaultAggregateFor, dimLabel, STOCK_METRICS } from './coverage'
import { DAILY_REPORT_AWAITING_METRICS } from './covered'
import {
  SUMMARY_STATUS_META,
  isManualPair,
  summaryRowStatus,
  type SummarySourceStatus,
} from './summary-source-status'
import type { Granularity, ImportStateRow, StatRow } from './types'
import { addDaysPHT, addMonthsPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import {
  SUMMARY_SECTIONS,
  rowCoverageKeys,
  type SummaryRowDef,
  type SummarySectionDef,
} from './summary-rows'

/**
 * Hard cap on rendered day columns. ~100 metric rows × 365 days is 36,500
 * table cells — enough DOM to make scrolling stutter on a laptop and hang a
 * phone. Past the cap the table keeps the MOST RECENT `MAX_SUMMARY_COLUMNS`
 * and reports how many it dropped, so the UI can say so out loud and point at
 * the Week / Month granularity that shows the whole range honestly. Silently
 * truncating would make the Total column a lie.
 */
export const MAX_SUMMARY_COLUMNS = 120

/** Where the manual-encoding deep link points for every manual-status row. */
const MANUAL_ENTRY_HREF = '/dashboard/admin/deployment/statistics/manual'

export type SummaryCell = {
  value: number | null
  /** 'app' | 'sheet' | 'manual' | 'app (ramp)' | '' — drives the cell tint. */
  source: string
  /** Import-estimated part of `value` (signed on derived rows: value − estimated
   *  is the exact part). 0 / absent when exact. Cells from buildSummaryTable always set it. */
  estimated?: number
  /** true when ANY input behind `value` carried an import estimate — render ≈.
   *  A flag, not a sign: an estimated 0.5 in minus an estimated 0.5 out is a net 0 that is still ≈. */
  hasEstimate?: boolean
  /** Days of this cell's column the weekly import has not covered yet (day: 0/1). */
  awaitingDays?: number
  /** Week/month cells: days of the bucket that had data (a lower bound when the
   *  row's terms observe different days). Absent for day cells. */
  observedDays?: number
  /** Week/month cells: calendar days the bucket spans. Absent for day cells. */
  totalDays?: number
}

export type SummaryBuiltRow = {
  id: string
  label: string
  hint?: string
  indent: number
  emphasis: boolean
  /** 'sum' | 'avg' — what the Total column holds, and its header caption. */
  aggregate: 'sum' | 'avg'
  cells: SummaryCell[]
  total: number | null
  /** Estimated part of `total` (0 when exact) and whether any visible cell had an estimate. */
  totalEstimated: number
  totalHasEstimate: boolean
  /** A term of the row is import-fed (DAILY_REPORT_AWAITING_METRICS) and not hand-entered: on a day awaiting the roster
   *  import its stored value is a placeholder or partial, not a count. Decided per (metric, dim): a manual pair (AWOL 2nd/3rd
   *  notice ...) carries a typed-in count that does not wait for the import. */
  importFed: boolean
  /** Metric keys to render a CoverageChip for — see rowCoverageKeys. */
  coverageKeys: string[]
  /** How this row gets its numbers today — the pill / scoreboard category. */
  status: SummarySourceStatus
  /** Plain-English "where this number comes from" (Data sources view). */
  sourceText: string
  sourceHref?: string
  sourceHrefLabel?: string
  /** Manual rows only: the Manual Entry metric the encode-now link targets. */
  encodeMetricKey?: string
}

export type SummaryBuiltSection = {
  id: string
  title: string
  note?: string
  rows: SummaryBuiltRow[]
}

export type SummaryColumn = {
  /** Bucket start, 'YYYY-MM-DD'. */
  day: string
  /** True for Sat/Sun — only ever set at 'day' granularity. */
  weekend: boolean
  /** Days of this column the weekly import has not covered yet (day: 0/1; 0 with no import state). */
  awaitingDays: number
  /** Calendar days the column spans (1, 7, or the month's length). */
  totalDays: number
  /** awaitingDays > 0 — the column header gets the "awaiting import" marker and its cells render muted. */
  awaiting: boolean
}

export type SummaryTable = {
  columns: SummaryColumn[]
  sections: SummaryBuiltSection[]
  /** Rows dropped by `hideEmptyRows`, so the UI can say how many are hidden. */
  hiddenRowCount: number
  /** Columns dropped by MAX_SUMMARY_COLUMNS, 0 when the range fitted. */
  droppedColumnCount: number
  /** Non-empty row counts per category, BEFORE the category filter — the
   *  scoreboard shows full counts even while filtered. */
  statusCounts: Record<SummarySourceStatus, number>
  /** Rows dropped by the active category filter (counted after hide-empty). */
  filteredRowCount: number
}

export type BuildSummaryOpts = {
  from: string
  to: string
  granularity: Granularity
  /** Drop Sat/Sun columns — the sheet only ever had Mon–Fri. Ignored unless
   *  granularity is 'day' (a week bucket has no weekday). */
  weekdaysOnly?: boolean
  /** Drop rows with no value in any VISIBLE column. Default true: over a
   *  30-day window the sheet-only metrics are all dashes, and 40 empty rows
   *  bury the live ones. */
  hideEmptyRows?: boolean
  /** Show only rows of this category (the scoreboard chip filter). */
  category?: SummarySourceStatus | null
  /** Weekly-import state per day (loadImportState). Marks columns / cells awaiting;
   *  days with no state row are not awaiting. */
  importState?: ImportStateRow[]
}

/** 0=Sun … 6=Sat, noon-UTC anchored per the repo's PHT date invariant. */
function dayOfWeek(day: string): number {
  return dayOfWeekPHT(day)
}

export function isWeekend(day: string): boolean {
  const dow = dayOfWeek(day)
  return dow === 0 || dow === 6
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * Two-line column header for a bucket: the date on top, the weekday (or the
 * bucket kind) beneath. Hand-formatted from the 'YYYY-MM-DD' parts rather
 * than `toLocaleDateString`, because these are calendar days, not timestamps —
 * the repo's timezone guard exists precisely to stop a locale call formatting
 * a day in the runtime's zone and rendering different text on server and
 * client.
 */
export function summaryColumnLabel(
  day: string,
  granularity: Granularity,
): { primary: string; secondary: string } {
  const [y, m, d] = day.split('-')
  const month = MONTHS[Number(m) - 1] ?? m
  if (granularity === 'month') return { primary: month, secondary: y }
  if (granularity === 'week') return { primary: `${month} ${Number(d)}`, secondary: 'week' }
  return { primary: `${month} ${Number(d)}`, secondary: DOW[dayOfWeek(day)] }
}

/**
 * The inclusive [from, to] span a bucket-start covers — what a column-header
 * drill link should pin the range to. A day is itself; a week is its 7 days;
 * a month runs to its own last day. (resolveStatsRange clamps `to` to yesterday
 * server-side, so a still-running bucket linking past it is fine.)
 */
export function bucketSpan(day: string, granularity: Granularity): { from: string; to: string } {
  if (granularity === 'day') return { from: day, to: day }
  const to = granularity === 'week' ? addDaysPHT(day, 6) : addDaysPHT(addMonthsPHT(day, 1), -1)
  return { from: day, to }
}

/**
 * Combine parallel era series into one, term by term, per era.
 *
 * `op: 'sum'` — sumOrNull semantics within each era: null only when EVERY
 * term is absent there, so a subtotal survives one silent dim.
 *
 * `op: 'diff'` — every term must be present in that era or the result is
 * null. This is the rule `netSeries` already applies to the movement chart:
 * a difference computed from half the data is not a smaller number, it is a
 * wrong one.
 *
 * Combining PER ERA (rather than merging each term to a single value first)
 * is what keeps the source tint honest — a net movement built from an app
 * `in` and a sheet `out` would be meaningless, and this shape cannot produce
 * one.
 *
 * Estimates (D7): the result's flag is set for an era when ANY contributing term
 * has one, and its `estimated` is the signed combination (Σ sign × term estimate),
 * so value − estimated is the exact part and cancelling estimates leave a net 0
 * that is still ≈. Bucket meta rides along (carryEraMeta): a sum keeps the widest
 * term's observedDays, a diff the weakest's.
 */
export function combineEraPoints(
  series: EraPoint[][],
  signs: number[],
  op: 'sum' | 'diff',
): EraPoint[] {
  if (series.length === 0) return []
  const len = series[0].length
  const out: EraPoint[] = []

  for (let i = 0; i < len; i++) {
    const point: EraPoint = { day: series[0][i].day, sheet: null, ramp: null, app: null, manual: null }
    for (const era of ERA_KEYS) {
      let acc = 0
      let estAcc = 0
      let anyPresent = false
      let allPresent = true
      let anyEstimate = false
      for (let t = 0; t < series.length; t++) {
        const term = series[t][i]
        const v = term?.[era] ?? null
        if (v === null) {
          allPresent = false
          continue
        }
        anyPresent = true
        const sign = signs[t] ?? 1
        acc += v * sign
        const e = eraEstimate(term, era)
        estAcc += e.estimated * sign
        if (e.hasEstimate) anyEstimate = true
      }
      const defined = op === 'diff' ? allPresent && anyPresent : anyPresent
      if (!defined) continue
      point[era] = round4(acc)
      if (anyEstimate) setEraEstimate(point, era, round4(estAcc))
    }
    carryEraMeta(point, series.map((s) => s[i]), op === 'diff' ? 'min' : 'max')
    out.push(point)
  }
  return out
}

/** 'avg' when EVERY metric behind the row is a stock (a point-in-time level —
 *  summing a week of them is meaningless); 'sum' otherwise. Mixed rows sum,
 *  because a sum containing a flow term is at least a defined quantity. */
export function rowAggregate(row: SummaryRowDef): 'sum' | 'avg' {
  const keys = [...new Set(row.terms.map((t) => t.metricKey))]
  return keys.length > 0 && keys.every((k) => STOCK_METRICS.has(k)) ? 'avg' : 'sum'
}

/** Aggregate the visible cells into the Total column. Null when no visible
 *  cell has a value — "absent ≠ zero" applies to the total too. Averages are
 *  taken over OBSERVED cells only and rounded to 2dp, matching
 *  bucketByGranularity's 'avg'. */
export function aggregateCells(cells: SummaryCell[], aggregate: 'sum' | 'avg'): number | null {
  return aggregateCellStats(cells, aggregate)?.value ?? null
}

/** `aggregateCells` with the estimate: the Total/Avg cell is ≈ (hasEstimate) when
 *  ANY observed cell is, and `estimated` sums (or averages, 2dp) like the value.
 *  Cells without the optional estimate fields count as exact. */
export function aggregateCellStats(
  cells: SummaryCell[], aggregate: 'sum' | 'avg',
): (StatValue & { value: number }) | null {
  const observed = cells.filter((c): c is SummaryCell & { value: number } => c.value !== null)
  if (observed.length === 0) return null
  const sum = observed.reduce((a, c) => a + c.value, 0)
  const estSum = observed.reduce((a, c) => a + (c.estimated ?? 0), 0)
  const hasEstimate = observed.some((c) => c.hasEstimate === true)
  if (aggregate === 'sum') return { value: round4(sum), estimated: round4(estSum), hasEstimate }
  return {
    value: Math.round((sum / observed.length) * 100) / 100,
    estimated: Math.round((estSum / observed.length) * 100) / 100,
    hasEstimate,
  }
}

function buildRow(
  rows: StatRow[],
  def: SummaryRowDef,
  opts: BuildSummaryOpts,
  visibleIdx: number[],
): SummaryBuiltRow {
  // A diff must be taken day-by-day and bucketed AFTER: bucketing each term
  // first would subtract aggregates computed over different observed-day
  // sets whenever one term has gaps the other doesn't (see bucketEraPoints).
  // Sum rows keep per-term bucketing — a sum over each term's own observed
  // days is exactly what a subtotal means.
  const termGranularity: Granularity = def.op === 'diff' ? 'day' : opts.granularity
  const series = def.terms.map((t) =>
    buildEraSeries(rows, t.metricKey, t.dim, {
      from: opts.from,
      to: opts.to,
      granularity: termGranularity,
      aggregate: defaultAggregateFor(t.metricKey),
      reliableFrom: coverageFor(t.metricKey)?.reliableFrom ?? null,
      importState: opts.importState,
    }),
  )
  const signs = def.terms.map((t) => t.sign ?? 1)
  let combined = combineEraPoints(series, signs, def.op)
  if (def.op === 'diff') combined = bucketEraPoints(combined, opts.granularity, rowAggregate(def))

  const cells: SummaryCell[] = visibleIdx.map((i) => {
    const p = combined[i]
    if (!p) return { value: null, source: '', estimated: 0, hasEstimate: false, awaitingDays: 0 }
    const stat = mergeStat(p)
    const cell: SummaryCell = {
      value: stat.value,
      source: sourceLabel(p),
      estimated: stat.estimated,
      hasEstimate: stat.hasEstimate,
      awaitingDays: p.awaitingDays ?? 0,
    }
    if (p.observedDays !== undefined) cell.observedDays = p.observedDays
    if (p.totalDays !== undefined) cell.totalDays = p.totalDays
    return cell
  })

  const aggregate = rowAggregate(def)
  const total = aggregateCellStats(cells, aggregate)

  const status = summaryRowStatus(def)
  const primaryKey = def.terms[0]?.metricKey
  const sourceText =
    def.sourceNote ??
    (status === 'derived'
      ? 'Derived — computed from other rows in this table, never encoded directly.'
      : (primaryKey ? coverageFor(primaryKey)?.source : undefined) ?? SUMMARY_STATUS_META[status].desc)
  const sourceHref = def.appHref ?? (status === 'manual' ? MANUAL_ENTRY_HREF : undefined)
  const sourceHrefLabel = def.appLabel ?? (status === 'manual' ? 'Manual Entry' : undefined)

  return {
    id: def.id,
    label: def.label,
    hint: def.hint,
    indent: def.indent ?? 0,
    emphasis: def.emphasis ?? false,
    aggregate,
    cells,
    total: total?.value ?? null,
    totalEstimated: total?.estimated ?? 0,
    totalHasEstimate: total?.hasEstimate ?? false,
    importFed: def.terms.some((t) => DAILY_REPORT_AWAITING_METRICS.has(t.metricKey) && !isManualPair(t.metricKey, t.dim)),
    coverageKeys: rowCoverageKeys(def),
    status,
    sourceText,
    sourceHref,
    sourceHrefLabel,
    encodeMetricKey: status === 'manual' && def.terms.length === 1 ? def.terms[0].metricKey : undefined,
  }
}

/**
 * Expand a dynamic section (barracks rooms) into real row defs from whatever
 * dims the loaded range actually holds. 'total' is excluded — the Manual
 * Entry tab reserves it, but a stray row must not become a phantom room.
 */
export function expandDynamicRows(rows: StatRow[], metricKey: string): SummaryRowDef[] {
  const seen = new Set<string>()
  for (const r of rows) {
    if (r.metric_key !== metricKey) continue
    if (r.dim === '' || r.dim === 'total') continue
    seen.add(r.dim)
  }
  const dimsSorted = [...seen].sort((a, b) => a.localeCompare(b))
  const out: SummaryRowDef[] = dimsSorted.map((dim) => ({
    id: `${metricKey}__${dim}`,
    // Mapped keys (the sheet-era room groups) read as their coverage label;
    // free-form Manual Entry room names fall through to the name as typed.
    label: dimLabel(metricKey, dim),
    op: 'sum' as const,
    indent: 1 as const,
    terms: [{ metricKey, dim }],
  }))
  if (out.length > 1) {
    out.unshift({
      id: `${metricKey}__all`,
      label: 'All rooms',
      op: 'sum',
      emphasis: true,
      terms: dimsSorted.map((dim) => ({ metricKey, dim })),
    })
  }
  return out
}

export function buildSummaryTable(
  rows: StatRow[],
  opts: BuildSummaryOpts,
  sectionDefs: SummarySectionDef[] = SUMMARY_SECTIONS,
): SummaryTable {
  const axis = enumerateBuckets(opts.from, opts.to, opts.granularity)
  const weekdaysOnly = opts.granularity === 'day' && opts.weekdaysOnly === true

  // Visible column indices into the FULL axis. buildEraSeries always returns
  // points on the full axis, so filtering here (rather than narrowing the
  // range) keeps week/month bucketing and the ramp/reliable split identical
  // whichever way the toggle is set.
  let visibleIdx: number[] = []
  for (let i = 0; i < axis.length; i++) {
    if (weekdaysOnly && isWeekend(axis[i])) continue
    visibleIdx.push(i)
  }

  // Keep the most recent columns when the range is too wide to render.
  const droppedColumnCount = Math.max(0, visibleIdx.length - MAX_SUMMARY_COLUMNS)
  if (droppedColumnCount > 0) visibleIdx = visibleIdx.slice(-MAX_SUMMARY_COLUMNS)

  const awaitingByColumn = awaitingByBucket(opts.importState, opts.granularity)
  const columns: SummaryColumn[] = visibleIdx.map((i) => ({
    day: axis[i],
    weekend: opts.granularity === 'day' && isWeekend(axis[i]),
    awaitingDays: awaitingByColumn.get(axis[i]) ?? 0,
    totalDays: bucketLength(axis[i], opts.granularity),
    awaiting: (awaitingByColumn.get(axis[i]) ?? 0) > 0,
  }))

  const hideEmpty = opts.hideEmptyRows !== false
  let hiddenRowCount = 0
  const statusCounts: Record<SummarySourceStatus, number> = { app: 0, manual: 0, sheet_only: 0, derived: 0 }
  let filteredRowCount = 0

  const sections: SummaryBuiltSection[] = []
  for (const section of sectionDefs) {
    const defs = section.dynamicMetricKey
      ? [...section.rows, ...expandDynamicRows(rows, section.dynamicMetricKey)]
      : section.rows

    const built: SummaryBuiltRow[] = []
    for (const def of defs) {
      const row = buildRow(rows, def, opts, visibleIdx)
      const empty = row.cells.every((c) => c.value === null)
      if (hideEmpty && empty) {
        hiddenRowCount++
        continue
      }
      statusCounts[row.status]++
      if (opts.category && row.status !== opts.category) {
        filteredRowCount++
        continue
      }
      built.push(row)
    }

    // A section whose every row is hidden disappears entirely — an empty
    // heading is noise, not information.
    if (built.length > 0) {
      sections.push({ id: section.id, title: section.title, note: section.note, rows: built })
    }
  }

  return { columns, sections, hiddenRowCount, droppedColumnCount, statusCounts, filteredRowCount }
}

/** Key of the companion CSV column holding the estimated part of a day column. */
const csvEstKey = (key: string) => `${key}__est`

/** Which day columns (by index) have an estimated cell in any row, and whether
 *  any Total/Avg is estimated — the CSV only grows "estimated part" columns where
 *  there is something to say, so exact ranges export exactly as before. */
function csvEstimateColumns(table: SummaryTable): { days: Set<number>; total: boolean } {
  const days = new Set<number>()
  let total = false
  for (const section of table.sections) {
    for (const row of section.rows) {
      if (row.totalHasEstimate) total = true
      row.cells.forEach((c, i) => {
        if (c.hasEstimate) days.add(i)
      })
    }
  }
  return { days, total }
}

/** The Metric cell. Child rows are indented with spaces, which hide a leading = + - @ from the shared
 *  formula-injection guard (escapeCsvCell only looks at the first character) — a typed barracks room
 *  name is always a child row — so for those the text marker goes in front of the indent. */
function csvMetric(row: SummaryBuiltRow): string {
  const text = row.indent > 0 ? `  ${row.label}` : row.label
  return row.indent > 0 && /^ +[=+\-@\t\r]/.test(text) ? `'${text}` : text
}

/** Flatten a built table into CSV rows: one object per metric row, with a
 *  column per visible day plus Section / Metric / Total. Shared by the CSV
 *  export so the file and the screen can never drift. Where any row has an
 *  import estimate in a day (or Total) column, a companion `<day>__est` /
 *  `total__est` column carries the estimated part of each ≈ cell (blank for
 *  exact cells). */
export function summaryCsvRows(table: SummaryTable): Array<Record<string, string | number | null>> {
  const est = csvEstimateColumns(table)
  return table.sections.flatMap((section) =>
    section.rows.map((row) => {
      const out: Record<string, string | number | null> = {
        section: section.title,
        metric: csvMetric(row),
        source: SUMMARY_STATUS_META[row.status].label,
        total: row.total,
      }
      if (est.total) out[csvEstKey('total')] = row.totalHasEstimate ? row.totalEstimated : null
      table.columns.forEach((col, i) => {
        out[col.day] = row.cells[i]?.value ?? null
        if (est.days.has(i)) out[csvEstKey(col.day)] = row.cells[i]?.hasEstimate ? (row.cells[i].estimated ?? 0) : null
      })
      return out
    }),
  )
}

export function summaryCsvColumns(table: SummaryTable): Array<{ key: string; label: string }> {
  const est = csvEstimateColumns(table)
  const columns: Array<{ key: string; label: string }> = [
    { key: 'section', label: 'Section' },
    { key: 'metric', label: 'Metric' },
    { key: 'source', label: 'Source' },
    { key: 'total', label: 'Total / Avg' },
  ]
  if (est.total) columns.push({ key: csvEstKey('total'), label: 'Total / Avg (estimated part)' })
  table.columns.forEach((c, i) => {
    // A column the weekly import has not covered yet says so in its header.
    const note = c.awaitingDays === 0 ? '' : c.totalDays === 1 ? ' (awaiting import)' : ` (${c.awaitingDays} of ${c.totalDays} days awaiting import)`
    columns.push({ key: c.day, label: `${c.day}${note}` })
    if (est.days.has(i)) columns.push({ key: csvEstKey(c.day), label: `${c.day} (estimated part)` })
  })
  return columns
}
