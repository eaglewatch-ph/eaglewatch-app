// lib/deployment-stats/tab-charts.ts
// Pure glue between the shaping layer (chart-data.ts) and the chart tabs (design
// 2026-10-30, T5b): one call builds a stacked chart's wide rows, its per-bucket coverage
// (`stackedBucketInfo` — the awaiting band and "n of N days" tooltips) and its table/CSV
// rows + columns FROM THE SAME ARGUMENTS, so the three can never drift apart. Also the few
// small derivations the tabs share: the provisional day for late-filed metrics, a difference of
// two KPI sums that keeps the estimate flag (D7), and the table companions of an era point.
// Client-safe, no React, no clock — every date arrives as an argument.
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  buildStackedSeries, mergeStat, sourceLabel, stackedBucketInfo, estKey,
  type BucketInfo, type EraPoint, type StackedRow,
} from './chart-data'
import {
  ROLLING_AVERAGE_LABEL, coverageNote, rollingAverage, stackedDayPoints, stackedTableColumns, stackedTableRows,
  type RollingAverageSeries, type RollingDayPoint, type TableColumn,
} from './chart-view'
import { formatStatValue, roundHalfUp } from './format'
import { round4, type AggregateMode, type StatValue } from './shape'
import type { Granularity, ImportStateRow, StatRow } from './types'

export type ChartDim = { key: string; label: string }

export type StackedModelOpts = {
  from: string
  to: string
  granularity: Granularity
  aggregate?: AggregateMode
  /** Dim holding the total the "Not split" remainder is taken from (default 'total'). */
  totalDim?: string
  /** When given, the bucket info carries how many days still await an import. */
  importState?: ImportStateRow[]
}

export type StackedChartModel = {
  /** Wide rows — what the chart draws. */
  rows: StackedRow[]
  /** Parallel to `rows` — drives the awaiting band and the "n of N days" tooltip line. */
  info: BucketInfo[]
  dims: ChartDim[]
  /** The table view and the CSV (stackedTableRows: rows + `awaiting` / `days_with_data`). */
  tableRows: Array<Record<string, string | number | null>>
  tableColumns: TableColumn[]
  /** True when no bucket has a number in any dim (the card shows its empty state). */
  isEmpty: boolean
}

function finish(rows: StackedRow[], info: BucketInfo[], dims: ChartDim[]): StackedChartModel {
  const keys = dims.map((d) => d.key)
  return {
    rows,
    info,
    dims,
    tableRows: stackedTableRows(rows, info),
    tableColumns: stackedTableColumns(dims),
    isEmpty: rows.every((r) => keys.every((k) => r[k] === null)),
  }
}

/** One metric split into `dims` (include `{ key: NOT_SPLIT_KEY, label: NOT_SPLIT_LABEL }` for the
 *  unsplit remainder). `statRows` may be grouped rows from `sumDimsToGroups`. */
export function stackedChartModel(
  statRows: StatRow[], metricKey: string, dims: ChartDim[], opts: StackedModelOpts,
): StackedChartModel {
  const { importState, ...series } = opts
  const keys = dims.map((d) => d.key)
  return finish(
    buildStackedSeries(statRows, metricKey, keys, series),
    stackedBucketInfo(statRows, metricKey, keys, { ...series, importState }),
    dims,
  )
}

/** One stacked segment taken from a (metric, dim) of its own — e.g. suspensions
 *  and investigations are two metrics drawn as the two segments of one bar. */
export type MetricPart = ChartDim & { metricKey: string; dim: string }

/** Several metrics drawn as the segments of one stacked chart: each part is shaped on its own
 *  (buildStackedSeries — era-deduped, closed-dim zeros, estimates) and zipped by bucket into
 *  wide rows keyed by the part's `key`. A bucket counts as observed when ANY part observed it
 *  (the widest part's count for week/month — a lower bound when parts observe different days). */
export function stackedMetricsModel(
  statRows: StatRow[], parts: MetricPart[], opts: StackedModelOpts,
): StackedChartModel {
  const { importState, ...series } = opts
  const shaped = parts.map((p) => buildStackedSeries(statRows, p.metricKey, [p.dim], series))
  const infos = parts.map((p) => stackedBucketInfo(statRows, p.metricKey, [p.dim], { ...series, importState }))
  const days = shaped[0]?.map((r) => r.day) ?? []
  const rows = days.map((day, i) => {
    // `as never`: the `{ day } & Record<string, number | null>` intersection can't be satisfied
    // by a literal that only assigns `day` up front (same escape as buildStackedSeries).
    const row: StackedRow = { day } as never
    parts.forEach((p, k) => {
      const part = shaped[k][i]
      row[p.key] = part[p.dim]
      const est = part[estKey(p.dim)]
      if (est != null) row[estKey(p.key)] = est
    })
    return row
  })
  const info: BucketInfo[] = days.map((_, i) => ({
    observedDays: Math.max(...infos.map((b) => b[i]?.observedDays ?? 0)),
    totalDays: infos[0]?.[i]?.totalDays ?? 1,
    awaitingDays: Math.max(...infos.map((b) => b[i]?.awaitingDays ?? 0)),
  }))
  return finish(rows, info, parts.map(({ key, label }) => ({ key, label })))
}

// ── In / out / net (the diverging movements chart) ─────────────────────────

/** Row keys of the diverging movements chart. */
export const FLOW_IN_KEY = 'in'
export const FLOW_OUT_KEY = 'out'
export const FLOW_NET_KEY = 'net'

/** Tooltip line for a bucket whose figures are not from the reliable app era (the era chart named
 *  these on each line; the bars carry them once per bucket). */
const ERA_SOURCE_NOTES: Record<string, string> = {
  sheet: 'Sheet era (hand-encoded)',
  manual: 'Manual entry',
  'app (ramp)': 'App ramp — unreliable',
}

export type FlowNetModel = {
  /** Wide rows on the buckets' axis: `in` and `out` as POSITIVE counts (the chart hangs `out` below
   *  zero itself, so tooltip, table and CSV read "Out 12"), `net` signed; `${key}__est` beside a figure
   *  that includes an import estimate (for `net` the signed estimated part, present even at 0). */
  rows: StackedRow[]
  /** Parallel to `rows`: awaiting days for the band, "n of N days have data" for the tooltip. */
  info: BucketInfo[]
  /** Parallel to `rows`: the era of the figures when it is not the app's, else null. */
  notes: Array<string | null>
}

/** In / out / net era points (one axis; `net` is netted per DAY and bucketed after, by the caller) →
 *  the rows the diverging chart draws. A bucket reads each point's single displayed value
 *  (`mergeStat`: app > sheet > manual > ramp — the value, estimate and Source of the table), so a
 *  bucket is one bar, not one per era. */
export function flowNetModel(inPoints: EraPoint[], outPoints: EraPoint[], netPoints: EraPoint[]): FlowNetModel {
  const outByDay = new Map(outPoints.map((p) => [p.day, p]))
  const netByDay = new Map(netPoints.map((p) => [p.day, p]))
  const rows: StackedRow[] = []
  const info: BucketInfo[] = []
  const notes: Array<string | null> = []
  for (const inP of inPoints) {
    const outP = outByDay.get(inP.day)
    const netP = netByDay.get(inP.day)
    // `as never`: the `{ day } & Record<string, number | null>` intersection can't be satisfied by a
    // literal that only assigns `day` up front (same escape as buildStackedSeries).
    const row: StackedRow = { day: inP.day } as never
    for (const [key, p] of [[FLOW_IN_KEY, inP], [FLOW_OUT_KEY, outP], [FLOW_NET_KEY, netP]] as const) {
      const stat = p ? mergeStat(p) : null
      row[key] = stat?.value ?? null
      if (stat && stat.value !== null && stat.hasEstimate) row[estKey(key)] = stat.estimated
    }
    rows.push(row)

    const flows = [inP, outP].filter((p): p is EraPoint => !!p)
    const observed = flows.map((p) => p.observedDays).filter((n): n is number => n !== undefined)
    const hasData = flows.some((p) => sourceLabel(p) !== '')
    info.push({
      // the widest side's count for week/month (a lower bound when in and out observe different days)
      observedDays: observed.length > 0 ? Math.max(...observed) : hasData ? 1 : 0,
      totalDays: flows.map((p) => p.totalDays).find((n): n is number => n !== undefined) ?? 1,
      awaitingDays: Math.max(0, ...flows.map((p) => p.awaitingDays ?? 0), netP?.awaitingDays ?? 0),
    })
    const eras = [...new Set(flows.map((p) => ERA_SOURCE_NOTES[sourceLabel(p)]).filter((n): n is string => !!n))]
    notes.push(eras.length > 0 ? eras.join(' · ') : null)
  }
  return { rows, info, notes }
}

/** The most recent days of a late-filed metric (beyond-12h extensions, unmanned-post reviews)
 *  are filed after the fact, so a range that ends yesterday reads low on its last days. */
export const PROVISIONAL_DAYS = 2

/** First provisional day for a range ending `yesterday` (server-passed — never the clock):
 *  the day before yesterday, i.e. the last PROVISIONAL_DAYS days of the range. */
export function provisionalFromYesterday(yesterday: string): string {
  return addDaysPHT(yesterday, -(PROVISIONAL_DAYS - 1))
}

/** `a − b` of two KPI sums, null if either is missing. The estimate flag is set when EITHER has
 *  one (D7: an estimated 0.5 in minus an estimated 0.5 out is a net 0 that is still ≈) and the
 *  estimated part is the signed difference, so value − estimated is the exact net. */
export function diffStat(a: StatValue | null, b: StatValue | null): StatValue | null {
  if (!a || !b || a.value === null || b.value === null) return null
  return {
    value: round4(a.value - b.value),
    estimated: round4(a.estimated - b.estimated),
    hasEstimate: a.hasEstimate || b.hasEstimate,
  }
}

/** The estimated part of an era point's displayed value, or null when it is exact (the table
 *  column "<label> (of which estimated)" appears only when some row has a number here). */
export function eraEstimatedCell(p: EraPoint | undefined): number | null {
  if (!p) return null
  const s = mergeStat(p)
  return s.hasEstimate ? s.estimated : null
}

/** Table/CSV companions of an era point's bucket, named like `stackedTableRows` names them:
 *  `awaiting` (days awaiting an import — only when > 0) and `days_with_data` ("3 of 7" — only
 *  when the bucket is partial). */
export function eraTableExtras(p: EraPoint | undefined): { awaiting: number | null; days_with_data: string | null } {
  return {
    awaiting: p?.awaitingDays && p.awaitingDays > 0 ? p.awaitingDays : null,
    days_with_data:
      p && coverageNote(p.observedDays, p.totalDays) ? `${p.observedDays} of ${p.totalDays}` : null,
  }
}

// ── 7-day rolling average (A1): the lead-in days and the table column ───────

/** Days before the range a day-granularity flow chart needs for the first day's full 7-day window. */
export const ROLLING_LEAD_IN_DAYS = 6

/** First day to LOAD for a tab that draws a 7-day average: the range start less the lead-in days. Never
 *  Overview's `prevFrom` — a tab with no previous-period tiles must not double a 90-day load. */
export function rollingLoadFrom(from: string): string {
  return addDaysPHT(from, -ROLLING_LEAD_IN_DAYS)
}

/** Overview loads rows AND import state from here: the earlier of its previous-period start and the lead-in
 *  start (a one-day range's previous period is one day back, the lead-in six). Its previous-period totals
 *  still read `prevFrom … from − 1` — only the load widens. */
export function overviewLoadFrom(range: { from: string; prevFrom: string }): string {
  const lead = rollingLoadFrom(range.from)
  return range.prevFrom < lead ? range.prevFrom : lead
}

/** The stats rows and import state of the lead-in days (plain, already-projected loader output). */
export type LeadIn = { rows: StatRow[]; importState: ImportStateRow[] }

/** The days [from − 6, from − 1] of already-loaded rows/state — the lead-in. */
export function leadInOf(rows: StatRow[], importState: ImportStateRow[], from: string): LeadIn {
  const start = rollingLoadFrom(from)
  const inLead = (day: string) => day >= start && day < from
  return { rows: rows.filter((r) => inLead(r.day)), importState: importState.filter((s) => inLead(s.day)) }
}

/** Splits rows/state loaded from `rollingLoadFrom(from)` into what the tab shapes ([from, …]) and the lead-in
 *  it passes down as `leadIn` — done on the server so the tab's own shaping never sees the extra days. */
export function splitLeadIn(
  rows: StatRow[], importState: ImportStateRow[], from: string,
): { rows: StatRow[]; importState: ImportStateRow[]; leadIn: LeadIn } {
  return {
    rows: rows.filter((r) => r.day >= from),
    importState: importState.filter((s) => s.day >= from),
    leadIn: leadInOf(rows, importState, from),
  }
}

/** The lead-in's own bucket axis: the six days before `from`, at day granularity. */
export function leadInAxis(from: string): { from: string; to: string; granularity: 'day' } {
  return { from: rollingLoadFrom(from), to: addDaysPHT(from, -1), granularity: 'day' }
}

/** The 7-day average line of a stacked flow chart at DAY granularity (undefined at week / month — no line).
 *  `lead` = the same chart shaped over `leadInAxis(from)`, so the first day has a full window. */
export function stackedAverage(
  model: StackedChartModel, lead: StackedChartModel | null | undefined, granularity: Granularity,
): RollingAverageSeries | undefined {
  if (granularity !== 'day') return undefined
  const keys = model.dims.map((d) => d.key)
  return rollingAverage(stackedDayPoints(model.rows, keys, model.info), {
    leadIn: lead ? stackedDayPoints(lead.rows, keys, lead.info) : undefined,
  })
}

/** Day points of a shaped era series (the Overview's net): the displayed value, whether it is ≈, whether
 *  the day awaits an import. */
export function eraDayPoints(points: EraPoint[]): RollingDayPoint[] {
  return points.map((p) => {
    const s = mergeStat(p)
    return { day: p.day, total: s.value, estimated: s.hasEstimate, awaiting: (p.awaitingDays ?? 0) > 0 }
  })
}

export const ROLLING_AVERAGE_COLUMN_KEY = 'rolling_avg_text'

/** A chart's table/CSV with a "7-day average" column: the figure as text, ≈ when an import estimate is behind
 *  it and "(provisional)" when a day of its window still awaits an import. Rows are matched by day; no column
 *  (rows and columns come back as given) when the chart draws no average or no day has one. */
export function withAverageColumn<R extends Record<string, string | number | null>>(
  tableRows: R[], tableColumns: TableColumn[], average: RollingAverageSeries | undefined,
): { tableRows: Array<R & { [ROLLING_AVERAGE_COLUMN_KEY]?: string | null }>; tableColumns: TableColumn[] } {
  if (!average || !average.some((p) => p.value !== null)) return { tableRows, tableColumns }
  const byDay = new Map(average.map((p) => [p.day, p]))
  const cell = (day: unknown): string | null => {
    const p = byDay.get(String(day))
    if (!p || p.value === null) return null
    return `${formatStatValue(p.value, { hasEstimate: p.hasEstimate, style: 'locale', maximumFractionDigits: 1 })}${p.provisional ? ' (provisional)' : ''}`
  }
  return {
    tableRows: tableRows.map((r) => ({ ...r, [ROLLING_AVERAGE_COLUMN_KEY]: cell(r.day) })),
    tableColumns: [...tableColumns, { key: ROLLING_AVERAGE_COLUMN_KEY, label: ROLLING_AVERAGE_LABEL }],
  }
}

/** The rows themselves when some of them has a number under `keys`, else none: a chart with nothing plotted
 *  and nothing in its table offers no table (U5) instead of a grid of dashes. */
export function rowsWithValues<R extends Record<string, string | number | null | undefined>>(rows: R[], keys: string[]): R[] {
  return rows.some((r) => keys.some((k) => typeof r[k] === 'number')) ? rows : []
}

// ── Overview tile trends (U16): the change in words, an arrow, a tone per metric ──

export type TrendTone = 'good' | 'bad' | 'neutral'
export type TileTrend = { text: string; tone: TrendTone }
export type TileTrendKind =
  | 'workforce' | 'net' | 'temporary_out' | 'relievers' | 'exits' | 'movement_in' | 'movement_out' | 'loans_started' | 'loans_returned'

/** For each tile: which direction is good for THAT metric and the words of the change. "18 fewer out than the
 *  previous period ↓": `${amount} ${up|down}${noun} than the previous period ${arrow}`. */
export const TILE_TREND: Record<TileTrendKind, { goodWhen: 'up' | 'down' | 'neutral'; up: string; down: string; one: string; many: string }> = {
  workforce: { goodWhen: 'neutral', up: 'more', down: 'fewer', one: 'guard', many: 'guards' },
  net: { goodWhen: 'up', up: 'higher', down: 'lower', one: '', many: '' },
  temporary_out: { goodWhen: 'down', up: 'more', down: 'fewer', one: 'out', many: 'out' },
  relievers: { goodWhen: 'down', up: 'more', down: 'fewer', one: 'lacking', many: 'lacking' },
  exits: { goodWhen: 'down', up: 'more', down: 'fewer', one: 'exit', many: 'exits' },
  // The two halves of the net: neither direction is good or bad on its own (headlines.ts: digest and PDF).
  movement_in: { goodWhen: 'neutral', up: 'more', down: 'fewer', one: 'in', many: 'in' },
  movement_out: { goodWhen: 'neutral', up: 'more', down: 'fewer', one: 'out', many: 'out' },
  // Borrowed-guard loans (PR 4b): more or fewer loans is neither good nor bad on its own.
  loans_started: { goodWhen: 'neutral', up: 'more', down: 'fewer', one: 'loan', many: 'loans' },
  loans_returned: { goodWhen: 'neutral', up: 'more', down: 'fewer', one: 'loan', many: 'loans' },
}

/** Current vs previous period as a tile trend: words + arrow, toned by whether that direction is good or bad
 *  for the metric (no change, and every direction of a neutral metric, is grey). ≈ when either side has an
 *  import estimate (D7), the amount to one decimal; undefined when either side has no data.
 *  `suffix` (covered.ts pairedCoveredDays) is appended when the two sides are only the matched covered days of
 *  periods that still have awaiting days: "… ↑ (4 matched covered days of 5)". */
export function tileTrend(
  kind: TileTrendKind, current: StatValue | null, previous: StatValue | null, suffix?: string,
): TileTrend | undefined {
  const diff = diffStat(current, previous)
  if (!diff || diff.value === null) return undefined
  const spec = TILE_TREND[kind]
  const tail = suffix ? ` ${suffix}` : ''
  const shown = diff.hasEstimate ? roundHalfUp(diff.value, 1) : diff.value
  if (shown === 0) return { text: `${diff.hasEstimate ? '≈ no' : 'No'} change from the previous period →${tail}`, tone: 'neutral' }
  const up = shown > 0
  const size = Math.abs(diff.value)
  const amount = diff.hasEstimate ? formatStatValue(size, { hasEstimate: true }) : String(size)
  const noun = Math.abs(shown) === 1 ? spec.one : spec.many
  const tone: TrendTone = spec.goodWhen === 'neutral' ? 'neutral' : (up === (spec.goodWhen === 'up') ? 'good' : 'bad')
  return { text: `${amount} ${up ? spec.up : spec.down}${noun ? ` ${noun}` : ''} than the previous period ${up ? '↑' : '↓'}${tail}`, tone }
}

/** The IDOF tile: deployed against the authorized headcount, in words with an arrow (authorized − deployed). */
export function idofTrend(gap: number | null): TileTrend | undefined {
  if (gap === null) return undefined
  if (gap > 0) return { text: `${gap} below authorized ↓`, tone: 'bad' }
  if (gap === 0) return { text: 'at authorized →', tone: 'good' }
  return { text: `${-gap} above authorized ↑`, tone: 'good' }
}
