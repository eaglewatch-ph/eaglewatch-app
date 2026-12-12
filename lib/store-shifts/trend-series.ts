// lib/store-shifts/trend-series.ts
//
// Pure trend math for the store-shifts Dashboard (spec §5). The page loads
// snapshot history (+ a live point built by buildSnapshotRows over today's
// rollup); everything the chart, the period summary and the tile sparklines
// show is derived here. No server imports — client components call it.
import type { SnapshotRow } from './snapshot-rows'
import { enumerateDates, formatShortDatePHT, formatRangeLabel } from './date-range'

export type TrendMetric =
  | 'totalPosts' | 'dayPosts' | 'nightPosts' | 'manHours' | 'authManHours' | 'netRelievers'
  | 'vacancies' | 'dqCount' | 'distinctStores' | 'authPosts' | 'authDayPosts' | 'authNightPosts'

export const TREND_METRICS: readonly TrendMetric[] = [
  'totalPosts', 'dayPosts', 'nightPosts', 'manHours', 'authManHours', 'netRelievers',
  'vacancies', 'dqCount', 'distinctStores', 'authPosts', 'authDayPosts', 'authNightPosts',
]

/** Metrics where a LOWER value is the good direction (everything else: higher is good). */
export const LOWER_IS_BETTER_METRICS: ReadonlySet<TrendMetric> = new Set<TrendMetric>(['vacancies', 'dqCount'])

/** Metrics with no good direction — relievers are a REQUIREMENT, so a rise is neither good nor bad. */
export const NEUTRAL_METRICS: ReadonlySet<TrendMetric> = new Set<TrendMetric>(['netRelievers'])

/** Tone of a period change for a metric — polarity-aware ("up" is bad for vacancies / DQ, neutral for relievers). */
export function changeTone(metric: TrendMetric, change: number | null): 'good' | 'bad' | 'neutral' {
  if (!change || NEUTRAL_METRICS.has(metric)) return 'neutral'
  const up = change > 0
  return up === !LOWER_IS_BETTER_METRICS.has(metric) ? 'good' : 'bad'
}

export type TrendValues = Record<TrendMetric, number | null>
export interface TrendPoint extends TrendValues { date: string; region: string }
export interface TrendDay { date: string; live: boolean; values: TrendValues }
export interface SeriesSummary {
  first: { date: string; value: number } | null
  last: { date: string; value: number; live: boolean } | null
  change: number | null
  /** average over days WITH a value (denominator = `days`) */
  avg: number | null
  days: number
  min: number | null
  max: number | null
}

const DB_COLUMN: Record<TrendMetric, keyof SnapshotRow> = {
  totalPosts: 'total_posts', dayPosts: 'day_posts', nightPosts: 'night_posts',
  manHours: 'man_hours', authManHours: 'auth_man_hours', netRelievers: 'net_relievers',
  vacancies: 'vacancies', dqCount: 'dq_count', distinctStores: 'distinct_stores',
  authPosts: 'auth_posts', authDayPosts: 'auth_day_posts', authNightPosts: 'auth_night_posts',
}

/** Select list for loadShiftTrend — every column TrendPoint reads. */
export const TREND_SELECT = ['snapshot_date', 'region', ...TREND_METRICS.map((m) => DB_COLUMN[m])].join(', ')

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export function pointFromDbRow(r: Record<string, unknown>): TrendPoint {
  const values = Object.fromEntries(TREND_METRICS.map((m) => [m, num(r[DB_COLUMN[m]])])) as TrendValues
  return { date: String(r.snapshot_date), region: String(r.region), ...values }
}

export function pointFromSnapshotRow(r: SnapshotRow): TrendPoint {
  return pointFromDbRow(r as unknown as Record<string, unknown>)
}

/**
 * First snapshot date whose `vacancies` is the required-minus-filled count. PR #3067 (deployed 2026-12-05 08:16 UTC)
 * changed the dashboards' vacancy count to that; before it the nightly job (23:50 PHT, snapshot_date = PHT date)
 * always stored 0 (verified live: every snapshot through 2026-12-04 has 0, 2026-12-05 is the first corrected one).
 * Earlier snapshot days are therefore "no data", not 0 — else the trend shows a fake jump on the first corrected day.
 */
export const VACANCY_COUNT_FROM = '2026-12-05'

const EMPTY: TrendValues = Object.fromEntries(TREND_METRICS.map((m) => [m, null])) as TrendValues
const valuesOf = (p: TrendPoint): TrendValues =>
  Object.fromEntries(TREND_METRICS.map((m) => [m, p[m]])) as TrendValues

export function buildTrendDays(
  points: TrendPoint[],
  live: TrendPoint[],
  range: { from: string; to: string },
  region: string,
): TrendDay[] {
  const byDate = new Map<string, TrendPoint>()
  for (const p of points) if (p.region === region) byDate.set(p.date, p)
  const livePt = live.find((p) => p.region === region && p.date === range.to)
  return enumerateDates(range.from, range.to).map((date) => {
    if (livePt && date === livePt.date) return { date, live: true, values: valuesOf(livePt) }
    const p = byDate.get(date)
    if (!p) return { date, live: false, values: { ...EMPTY } }
    const values = valuesOf(p)
    // Every snapshot point passes here (trend views and tiles); the live point never does.
    if (date < VACANCY_COUNT_FROM) values.vacancies = null
    return { date, live: false, values }
  })
}

/** The auth_* columns the nightly job stamps (migration 20261005160000). */
const AUTH_METRICS: readonly TrendMetric[] = ['authPosts', 'authDayPosts', 'authNightPosts']

/**
 * First SNAPSHOT day (date order) that carries any authorized-guard value — the real
 * start of auth history in the loaded range, derived from data rather than a date
 * hard-coded at build time. The live point is excluded: it is built from today's
 * roster, so it always has auth values and says nothing about stamped history.
 * Null when no stamped day in the range has one (history not accrued / not in range).
 */
export function firstAuthSnapshotDay(days: TrendDay[]): string | null {
  let first: string | null = null
  for (const d of days) {
    if (d.live || !AUTH_METRICS.some((m) => d.values[m] != null)) continue
    if (first === null || d.date < first) first = d.date
  }
  return first
}

/**
 * Footnote for the authorized-guard view, describing ONLY the selected range (it cannot know whether recording started
 * before the range). null = nothing to say (the range opens on stamped data).
 */
export function authHistoryNote(days: TrendDay[], rangeFrom: string): string | null {
  const start = firstAuthSnapshotDay(days)
  if (start === rangeFrom) return null
  if (start) return `Authorized-guard history starts ${formatShortDatePHT(start)} — earlier days show no data.`
  const hasLive = days.some((d) => d.live)
  if (!days.some((d) => !d.live)) return hasLive ? 'Only today\'s live value is shown — pick an earlier start date to see authorized-guard history.' : null
  return hasLive
    ? 'No authorized-guard history recorded in this range (it is recorded nightly) — only today\'s live value is shown.'
    : 'No authorized-guard history recorded in this range (it is recorded nightly).'
}

/** Footnote for the vacancies view: only when the selected range opens before the count change (else null). */
export function vacancyHistoryNote(rangeFrom: string): string | null {
  if (rangeFrom >= VACANCY_COUNT_FROM) return null
  return `Vacant posts are counted against required posts from ${formatRangeLabel(VACANCY_COUNT_FROM, VACANCY_COUNT_FROM)} — earlier days show no data.`
}

export function trendRegions(points: TrendPoint[], live: TrendPoint[], preferred: string[]): string[] {
  const present = new Set<string>()
  for (const p of points) present.add(p.region)
  for (const p of live) present.add(p.region)
  present.delete('Combined')
  const ordered = preferred.filter((r) => present.has(r))
  const extras = [...present].filter((r) => !preferred.includes(r)).sort((a, b) => a.localeCompare(b))
  return ['Combined', ...ordered, ...extras]
}

export function summarizeSeries(days: TrendDay[], metric: TrendMetric): SeriesSummary {
  const vals = days
    .map((d) => ({ date: d.date, live: d.live, value: d.values[metric] }))
    .filter((v): v is { date: string; live: boolean; value: number } => v.value != null)
  if (vals.length === 0) return { first: null, last: null, change: null, avg: null, days: 0, min: null, max: null }
  const first = vals[0]
  const last = vals[vals.length - 1]
  const sum = vals.reduce((a, v) => a + v.value, 0)
  const round2 = (n: number) => Math.round(n * 100) / 100
  return {
    first: { date: first.date, value: first.value },
    last: { date: last.date, value: last.value, live: last.live },
    change: round2(last.value - first.value),
    avg: round2(sum / vals.length),
    days: vals.length,
    min: Math.min(...vals.map((v) => v.value)),
    max: Math.max(...vals.map((v) => v.value)),
  }
}

/** Data-fitted Y domain with 10% padding, floored at 0; constant/single → ±1. */
export function fitDomain(values: Array<number | null>): [number, number] | null {
  const nums = values.filter((v): v is number => v != null && Number.isFinite(v))
  if (nums.length === 0) return null
  const lo = Math.min(...nums)
  const hi = Math.max(...nums)
  if (lo === hi) return [Math.max(0, lo - 1), hi + 1]
  const pad = (hi - lo) * 0.1
  return [Math.max(0, lo - pad), hi + pad]
}

export function sparkSeries(days: TrendDay[], metric: TrendMetric): Array<number | null> {
  return days.map((d) => d.values[metric])
}

/** "+5 since Sep 5" / "−2.5 since Sep 5" / "no change since Sep 5"; with `endpoints` (a range that ends before today)
 *  "+5 Sep 5 → Sep 30" — both days with a value, so the delta can't be read as running to today. null under 2 values. */
export function deltaNote(
  s: SeriesSummary,
  fmtValue: (n: number) => string = (n) => n.toLocaleString('en-PH'),
  opts?: { endpoints?: boolean },
): string | null {
  if (!s.first || !s.last || s.days < 2 || s.change == null) return null
  const span = opts?.endpoints
    ? `${formatShortDatePHT(s.first.date)} → ${formatShortDatePHT(s.last.date)}`
    : `since ${formatShortDatePHT(s.first.date)}`
  if (s.change === 0) return `no change ${span}`
  return `${s.change > 0 ? '+' : '−'}${fmtValue(Math.abs(s.change))} ${span}`
}

/** A Dashboard tile's sparkline + delta note. A range that ends before today names both endpoints. */
export function tileTrend(days: TrendDay[], metric: TrendMetric, range: { to: string }, today: string) {
  const s = summarizeSeries(days, metric)
  return { spark: sparkSeries(days, metric), note: deltaNote(s, undefined, { endpoints: range.to < today }) ?? undefined }
}
