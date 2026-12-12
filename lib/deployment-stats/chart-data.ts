// lib/deployment-stats/chart-data.ts
// Pure chart-shaping for Deployment Statistics. Client-safe (imported by the
// 'use client' tab views). Encodes the page's three data-honesty rules:
// absent days are null (the line gaps), app rows before `reliableFrom` are a
// separate muted "ramp" series, and overlap days never double-count.
//
// Import estimates (docs/brainstorms/2026-10-30-stats-import-days-design.md):
// every shaped value that can contain a spread from the weekly roster import
// carries it, in the shape that fits the container —
//   - EraPoint: `estimated` / `hasEstimate` PER ERA CHANNEL (only emitted when a
//     channel has one), plus `observedDays` / `totalDays` on week/month buckets
//     and `awaitingDays` once marked against the import state;
//   - stacked wide rows: `${dim}__est` next to `${dim}` (only when that dim has one);
//   - KPI sums / sparklines: `StatValue` ({ value, estimated, hasEstimate });
//   - derived values (net, combined rows, buckets of those) OR the flag over their
//     inputs and carry the SIGNED estimated combination, so an estimated 0.5 in
//     minus an estimated 0.5 out is a net 0 that is still ≈ (D7).
// Data with no estimate keeps the exact shape it had before.
//
// Zero rather than blank (D2): for the metrics in coverage.ts CLOSED_DIM_SETS a
// day whose anchor row exists but whose dim row does not really had 0 of that
// dim. `closedDimZeroRows` is the ONE place that rule lives; buildEraSeries,
// buildStackedSeries, sumDimsToGroups and sumKpiStat all use it.
import type { Granularity, ImportStateRow, StatRow } from './types'
import {
  bucketByGranularity, bucketLength, round4, weekStart, monthStart,
  type AggregateMode, type BucketRow, type StatValue,
} from './shape'
import { CLOSED_DIM_SETS, SHEET_ERA_END, closedDimsFor, isClosedDim } from './coverage'
import { addDaysPHT, addMonthsPHT } from '@/lib/datetime/pht'

export type { StatValue } from './shape'

/** The four era channels of an EraPoint. */
export const ERA_KEYS = ['sheet', 'ramp', 'app', 'manual'] as const
export type EraKey = (typeof ERA_KEYS)[number]
export type EraEstimates = Record<EraKey, number>
export type EraFlags = Record<EraKey, boolean>

export type EraPoint = {
  day: string
  sheet: number | null
  ramp: number | null   // app-source rows before reliableFrom — render muted
  app: number | null
  manual: number | null
  /** Import-estimated part of each channel's value (signed for derived points:
   *  value − estimated is the exact part). Omitted when no channel has one. */
  estimated?: EraEstimates
  /** true for a channel when ANY input behind its value had an estimate — a flag,
   *  not a sign (a net of two cancelling estimates is 0 and still ≈). Omitted
   *  when no channel has one. */
  hasEstimate?: EraFlags
  /** Week/month buckets: days in the bucket that had data in any era. */
  observedDays?: number
  /** Week/month buckets: calendar days the bucket spans (7, or the month's length). */
  totalDays?: number
  /** Days in the bucket the weekly import has not covered yet (see markAwaiting).
   *  Omitted when none. */
  awaitingDays?: number
}

function newPoint(day: string): EraPoint {
  return { day, sheet: null, ramp: null, app: null, manual: null }
}

/** Record an import estimate on one era channel of a point (flag + signed part). */
export function setEraEstimate(p: EraPoint, era: EraKey, estimated: number): void {
  p.estimated ??= { sheet: 0, ramp: 0, app: 0, manual: 0 }
  p.hasEstimate ??= { sheet: false, ramp: false, app: false, manual: false }
  p.estimated[era] = estimated
  p.hasEstimate[era] = true
}

/** Estimate of one era channel of a point; zero / false when it has none. */
export function eraEstimate(p: EraPoint, era: EraKey): { estimated: number; hasEstimate: boolean } {
  return { estimated: p.estimated?.[era] ?? 0, hasEstimate: p.hasEstimate?.[era] ?? false }
}

/** The channel `mergeVal` shows for a point (app > sheet > manual > ramp), or null. */
function mergeEra(p: EraPoint): EraKey | null {
  if (p.app !== null) return 'app'
  if (p.sheet !== null) return 'sheet'
  if (p.manual !== null) return 'manual'
  if (p.ramp !== null) return 'ramp'
  return null
}

/** True when a bucket row carries an import estimate (flag on buckets, estimated > 0 on day rows). */
function rowHasEstimate(r: BucketRow): boolean {
  return r.hasEstimate ?? (r.estimated ?? 0) > 0
}

function noStat(): StatValue {
  return { value: null, estimated: 0, hasEstimate: false }
}

/** The inputs (a day-granularity list) and `ImportStateRow`s → the set of days
 *  no weekly import has covered yet. Days with no state row are NOT awaiting. */
export function awaitingDaySet(importState: ImportStateRow[] | undefined): Set<string> {
  const out = new Set<string>()
  for (const s of importState ?? []) if (s.awaiting) out.add(s.day)
  return out
}

/** bucket start → number of awaiting days inside that bucket. */
export function awaitingByBucket(
  importState: ImportStateRow[] | undefined, granularity: Granularity,
): Map<string, number> {
  const bucketStart = granularity === 'day' ? (d: string) => d : granularity === 'week' ? weekStart : monthStart
  const counts = new Map<string, number>()
  for (const day of awaitingDaySet(importState)) {
    const b = bucketStart(day)
    counts.set(b, (counts.get(b) ?? 0) + 1)
  }
  return counts
}

/** Mark points on the bucket axis with how many of their days are still awaiting
 *  an import (day: 1; week/month: the count). Points with none are returned as is. */
export function markAwaiting(
  points: EraPoint[], importState: ImportStateRow[] | undefined, granularity: Granularity,
): EraPoint[] {
  const counts = awaitingByBucket(importState, granularity)
  if (counts.size === 0) return points
  return points.map((p) => {
    const n = counts.get(p.day)
    return n ? { ...p, awaitingDays: n } : p
  })
}

/**
 * Zero rows for a metric's CLOSED dims (D2). `rows` must hold the metric's
 * anchor rows and its closed-dim rows for the span of interest (extra metrics
 * are ignored). For every (day) where the anchor exists (app source) and a wanted
 * closed dim has no row, one synthetic `value: 0` app row is returned — the SQL
 * only writes the dims that occurred, so the gap IS a zero. Answered-only splits
 * and any dim outside the metric's set are never filled. Returns only the new rows.
 */
export function closedDimZeroRows(
  rows: StatRow[], metricKey: string, dims?: readonly string[],
): StatRow[] {
  const set = CLOSED_DIM_SETS[metricKey]
  if (!set) return []
  const wanted = dims ? set.dims.filter((d) => dims.includes(d)) : set.dims
  if (wanted.length === 0) return []
  const anchors = new Set<string>()
  const present = new Set<string>()
  for (const r of rows) {
    if (r.metric_key !== metricKey || r.source !== 'app') continue
    present.add(`${r.day}\u0000${r.dim}`)
    if (set.anchor === 'total' ? r.dim === 'total' : set.dims.includes(r.dim)) anchors.add(r.day)
  }
  const out: StatRow[] = []
  for (const day of [...anchors].sort()) {
    for (const dim of wanted) {
      if (!present.has(`${day}\u0000${dim}`)) out.push({ day, metric_key: metricKey, dim, value: 0, source: 'app' })
    }
  }
  return out
}

/** The rows of a metric inside [from, to] that decide closed-dim zeros: its
 *  anchor ('total') and every closed dim. */
function zeroContext(rows: StatRow[], metricKey: string, from: string, to: string): StatRow[] {
  const closed = closedDimsFor(metricKey)
  return rows.filter(
    (r) => r.metric_key === metricKey && r.day >= from && r.day <= to && (r.dim === 'total' || closed.includes(r.dim)),
  )
}

/** Every bucket start in [from, to] inclusive, so absent days/weeks/months
 *  exist as all-null points and Recharts (connectNulls=false) gaps the line. */
export function enumerateBuckets(from: string, to: string, granularity: Granularity): string[] {
  const stepDays = granularity === 'day' ? 1 : granularity === 'week' ? 7 : 0
  const start =
    granularity === 'day' ? from : granularity === 'week' ? weekStart(from) : monthStart(from)
  const out: string[] = []
  let cur = start
  while (cur <= to) {
    out.push(cur)
    const next = stepDays > 0 ? addDaysPHT(cur, stepDays) : addMonthsPHT(cur, 1)
    // Past 9999-12-31 the next key is "+010000-…", which sorts BEFORE "9999-…": stop instead of looping forever.
    if (!(next > cur)) break
    cur = next
  }
  return out
}

export type SeriesOpts = {
  from: string
  to: string
  granularity: Granularity
  aggregate?: AggregateMode
  /** coverageFor(key).reliableFrom — app buckets strictly before this land in `ramp`. */
  reliableFrom?: string | null
  /** When given, points are marked with how many of their days are awaiting an import (markAwaiting). */
  importState?: ImportStateRow[]
}

/** One (metric, dim) → era-split points on a complete bucket axis.
 *  Buckets with no row stay null in every era (rule 1). The ramp/reliable
 *  split is decided on each row's RAW day BEFORE bucketing, not on the
 *  bucket's start day — a week/month bucket can straddle `reliableFrom`,
 *  and bucketing first would merge ramp-quality and reliable rows into one
 *  number filed entirely under whichever era the bucket's first day landed
 *  in. Sheet/manual rows and the two app subsets are bucketed SEPARATELY so
 *  each keeps its own aggregate (sum/avg/last computed only over its own
 *  observed days), then merged onto the shared bucket axis. Where the ramp
 *  meets the reliable era on ADJACENT buckets, the first reliable point is
 *  copied into `ramp` so the two segments visually join instead of gapping.
 *
 *  A CLOSED dim (coverage.ts CLOSED_DIM_SETS) with no row on a day whose anchor
 *  row exists reads 0, not null (D2). Estimates ride along per era channel;
 *  week/month points carry observedDays/totalDays; `opts.importState` adds
 *  awaitingDays. */
export function buildEraSeries(
  rows: StatRow[], metricKey: string, dim: string, opts: SeriesOpts,
): EraPoint[] {
  const filtered = rows.filter(
    (r) => r.metric_key === metricKey && r.dim === dim && r.day >= opts.from && r.day <= opts.to,
  )
  if (isClosedDim(metricKey, dim)) {
    filtered.push(...closedDimZeroRows(zeroContext(rows, metricKey, opts.from, opts.to), metricKey, [dim]))
  }
  const isRamp = (r: StatRow) => r.source === 'app' && !!opts.reliableFrom && r.day < opts.reliableFrom
  const nonApp = filtered.filter((r) => r.source === 'sheet' || r.source === 'manual')
  const rampRows = filtered.filter((r) => r.source === 'app' && isRamp(r))
  const appRows = filtered.filter((r) => r.source === 'app' && !isRamp(r))

  const aggregate = opts.aggregate ?? 'sum'
  const bucketedNonApp = bucketByGranularity(nonApp, opts.granularity, aggregate)
  const bucketedRamp = bucketByGranularity(rampRows, opts.granularity, aggregate)
  const bucketedApp = bucketByGranularity(appRows, opts.granularity, aggregate)

  const points = new Map<string, EraPoint>(
    enumerateBuckets(opts.from, opts.to, opts.granularity).map((day) => [day, newPoint(day)]),
  )
  const put = (p: EraPoint, era: EraKey, r: BucketRow) => {
    p[era] = r.value
    if (rowHasEstimate(r)) setEraEstimate(p, era, r.estimated ?? 0)
  }
  for (const r of bucketedNonApp) {
    const p = points.get(r.day)
    if (!p) continue
    put(p, r.source === 'sheet' ? 'sheet' : 'manual', r)
  }
  for (const r of bucketedRamp) {
    const p = points.get(r.day)
    if (p) put(p, 'ramp', r)
  }
  for (const r of bucketedApp) {
    const p = points.get(r.day)
    if (p) put(p, 'app', r)
  }
  const out = [...points.values()]
  const firstApp = out.findIndex((p) => p.app !== null)
  if (firstApp > 0 && out[firstApp - 1].ramp !== null) {
    out[firstApp].ramp = out[firstApp].app
    if (out[firstApp].hasEstimate?.app) setEraEstimate(out[firstApp], 'ramp', out[firstApp].estimated!.app)
  }
  if (opts.granularity !== 'day') {
    const bucketStart = opts.granularity === 'week' ? weekStart : monthStart
    const observed = new Map<string, Set<string>>()
    for (const r of filtered) {
      const b = bucketStart(r.day)
      const set = observed.get(b)
      if (set) set.add(r.day)
      else observed.set(b, new Set([r.day]))
    }
    for (const p of out) {
      p.observedDays = observed.get(p.day)?.size ?? 0
      p.totalDays = bucketLength(p.day, opts.granularity)
    }
  }
  return opts.importState ? markAwaiting(out, opts.importState, opts.granularity) : out
}

/** Rule for days where multiple sources have rows (the app backfill reaches
 *  back to 2026-02-01): a caller summing without this dedupe double-counts.
 *  Full priority order, highest wins, via an explicit rank so the pick is
 *  deterministic regardless of input order (same-source duplicates can't
 *  occur — source is part of the table PK):
 *    day <= SHEET_ERA_END:  sheet (3) > manual (2) > app (1)
 *    day >  SHEET_ERA_END:  app (3)   > manual (2) > sheet (1) */
const SHEET_ERA_RANK: Record<StatRow['source'], number> = { sheet: 3, manual: 2, app: 1 }
const APP_ERA_RANK: Record<StatRow['source'], number> = { app: 3, manual: 2, sheet: 1 }

export function pickEraRows(rows: StatRow[]): StatRow[] {
  const chosen = new Map<string, StatRow>()
  for (const r of rows) {
    const key = `${r.day} ${r.metric_key} ${r.dim}`
    const prev = chosen.get(key)
    if (!prev) { chosen.set(key, r); continue }
    const rank = r.day <= SHEET_ERA_END ? SHEET_ERA_RANK : APP_ERA_RANK
    chosen.set(key, rank[r.source] > rank[prev.source] ? r : prev)
  }
  return [...chosen.values()]
}

// ── Stacked series ──────────────────────────────────────────────────────────

/** Wide stacked row: `day` plus one number|null per dim. A dim whose value
 *  includes an import estimate also has `${dim}__est` (see estKey). */
export type StackedRow = { day: string } & Record<string, number | null>

/** Dim key of the "Not split" remainder segment (see buildStackedSeries). */
export const NOT_SPLIT_KEY = 'not_split'
/** Display label of the remainder segment. */
export const NOT_SPLIT_LABEL = 'Not split'
/** Suffix of the companion key holding a dim's estimated part in a wide row. */
export const EST_SUFFIX = '__est'

/** `${dim}__est` — the wide-row key of a dim's import-estimated part. */
export function estKey(dim: string): string {
  return `${dim}${EST_SUFFIX}`
}

/** Estimated part of one dim of a wide row (0 when exact or absent). */
export function stackedEstimated(row: StackedRow, dim: string): number {
  return row[estKey(dim)] ?? 0
}

/** True when a dim of a wide row contains an import estimate. Stacked values are
 *  sums of non-negative rows, so presence of the companion key IS the flag. */
export function stackedHasEstimate(row: StackedRow, dim: string): boolean {
  return row[estKey(dim)] != null
}

/** Per-bucket coverage for a stacked chart — see stackedBucketInfo. */
export type BucketInfo = { observedDays: number; totalDays: number; awaitingDays: number }

// `reliableFrom` (no ramp in a stack) and `importState` (use stackedBucketInfo) are omitted on
// purpose: passing either would silently do nothing.
type StackedOpts = Omit<SeriesOpts, 'reliableFrom' | 'importState'> & {
  /** Dim holding the total the "Not split" remainder is taken from. Default 'total'. */
  totalDim?: string
}

/** Rows a stacked series draws from: metric/dim/range filtered, closed-dim zeros
 *  added, era-deduped, and the "Not split" remainder appended when requested. */
function stackedSourceRows(
  rows: StatRow[], metricKey: string, dims: string[], opts: StackedOpts,
): StatRow[] {
  const wantNotSplit = dims.includes(NOT_SPLIT_KEY)
  const splitDims = dims.filter((d) => d !== NOT_SPLIT_KEY)
  const totalDim = opts.totalDim ?? 'total'
  const read = new Set(wantNotSplit ? [...splitDims, totalDim] : splitDims)
  const filtered = rows.filter(
    (r) => r.metric_key === metricKey && read.has(r.dim) && r.day >= opts.from && r.day <= opts.to,
  )
  const closedWanted = splitDims.filter((d) => isClosedDim(metricKey, d))
  if (closedWanted.length > 0) {
    filtered.push(...closedDimZeroRows(zeroContext(rows, metricKey, opts.from, opts.to), metricKey, closedWanted))
  }
  const picked = pickEraRows(filtered)
  if (!wantNotSplit) return picked

  // "Not split" = total − Σ split dims, per day, taken from what the chart shows
  // (so an answered-only split that was never answered leaves the WHOLE total
  // unsplit, and a sheet-era total with no split reads fully unsplit).
  const byDay = new Map<string, { total?: StatRow; sum: number; est: number }>()
  for (const r of picked) {
    const entry = byDay.get(r.day) ?? { sum: 0, est: 0 }
    if (r.dim === totalDim) entry.total = r
    else if (splitDims.includes(r.dim)) {
      entry.sum += r.value
      entry.est += r.estimated ?? 0
    }
    byDay.set(r.day, entry)
  }
  const keep = picked.filter((r) => splitDims.includes(r.dim))
  for (const [day, { total, sum, est }] of byDay) {
    if (!total) continue
    const value = Math.max(0, round4(total.value - sum))
    const remainderEst = Math.min(value, Math.max(0, round4((total.estimated ?? 0) - est)))
    const row: StatRow = { day, metric_key: metricKey, dim: NOT_SPLIT_KEY, value, source: total.source }
    if (remainderEst > 0) row.estimated = remainderEst
    keep.push(row)
  }
  return keep
}

/** Long rows → wide stacked rows {day, [dim]: value|null} on a complete
 *  bucket axis. Era-dedupes first (pickEraRows) — a stacked chart draws ONE
 *  stack per day, so overlap days must resolve to a single source, rather
 *  than ramp-splitting like `buildEraSeries` does. There is no ramp concept
 *  in a stack, so `reliableFrom` is excluded from the opts type — a caller
 *  passing it would have no effect, which is worse than a compile error.
 *
 *  - CLOSED dims (coverage.ts) with no row on a day whose total row exists read
 *    0; answered-only splits stay null when absent (D2).
 *  - Include NOT_SPLIT_KEY in `dims` to get a remainder segment per bucket =
 *    total − Σ the other dims (the share of the total no split accounts for;
 *    labelled NOT_SPLIT_LABEL), with its own estimated part.
 *  - A dim whose value includes an import estimate gets `${dim}__est` beside it
 *    (estKey); rows without estimates are exactly the old shape. */
export function buildStackedSeries(
  rows: StatRow[], metricKey: string, dims: string[], opts: StackedOpts,
): StackedRow[] {
  const bucketed = bucketByGranularity(
    stackedSourceRows(rows, metricKey, dims, opts), opts.granularity, opts.aggregate ?? 'sum',
  )
  const points = new Map<string, StackedRow>(
    enumerateBuckets(opts.from, opts.to, opts.granularity).map((day) => {
      const p: StackedRow = { day } as never
      for (const d of dims) p[d] = null
      return [day, p]
    }),
  )
  for (const r of bucketed) {
    const p = points.get(r.day)
    if (!p) continue
    p[r.dim] = round4((p[r.dim] ?? 0) + r.value)
    if (rowHasEstimate(r)) {
      const k = estKey(r.dim)
      p[k] = round4((p[k] ?? 0) + (r.estimated ?? 0))
    }
  }
  return [...points.values()]
}

/** Coverage of each bucket of a stacked chart, parallel to the rows
 *  `buildStackedSeries` returns for the same arguments: how many of the bucket's
 *  days had data in any of the dims (a zero-filled day counts), how many days the
 *  bucket spans, and how many are still awaiting an import. Drive "n of N days
 *  have data" and the awaiting band from it. */
export function stackedBucketInfo(
  rows: StatRow[], metricKey: string, dims: string[],
  opts: StackedOpts & { importState?: ImportStateRow[] },
): BucketInfo[] {
  const bucketStart = opts.granularity === 'day' ? (d: string) => d : opts.granularity === 'week' ? weekStart : monthStart
  const observed = new Map<string, Set<string>>()
  for (const r of stackedSourceRows(rows, metricKey, dims, opts)) {
    const b = bucketStart(r.day)
    const set = observed.get(b)
    if (set) set.add(r.day)
    else observed.set(b, new Set([r.day]))
  }
  const awaiting = awaitingByBucket(opts.importState, opts.granularity)
  return enumerateBuckets(opts.from, opts.to, opts.granularity).map((day) => ({
    observedDays: observed.get(day)?.size ?? 0,
    totalDays: bucketLength(day, opts.granularity),
    awaitingDays: awaiting.get(day) ?? 0,
  }))
}

/** Top-`n` dims of a metric by summed value (era-deduped, 'total' and ''
 *  excluded), for folding wide dim sets into ≤5 series. */
export function topDims(rows: StatRow[], metricKey: string, n: number): string[] {
  const sums = new Map<string, number>()
  for (const r of pickEraRows(rows.filter((r) => r.metric_key === metricKey))) {
    if (r.dim === 'total' || r.dim === '') continue
    sums.set(r.dim, (sums.get(r.dim) ?? 0) + r.value)
  }
  return [...sums.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([d]) => d)
}

/** Re-key rows dim→group per `groups` (a coverage `dimGroups` map); dims in
 *  no group fold into 'other'; 'total' and '' are dropped unless
 *  `opts.keepTotal` (needed for the "Not split" remainder). Values and
 *  estimated parts sum within a group.
 *
 *  For a metric with a closed dim set, every group of `groups` (plus 'other')
 *  reads 0 on a day whose total row exists but had no member (D2), so a quiet
 *  day is a row of zeros rather than a blank. Use for the Movements grouped
 *  stacks. */
export function sumDimsToGroups(
  rows: StatRow[], metricKey: string, groups: Record<string, string[]>,
  opts: { keepTotal?: boolean } = {},
): StatRow[] {
  const dimToGroup = new Map<string, string>()
  for (const [g, dims] of Object.entries(groups)) for (const d of dims) dimToGroup.set(d, g)
  const acc = new Map<string, StatRow>()
  const metricRows = rows.filter((r) => r.metric_key === metricKey)
  const zeros = closedDimZeroRows(metricRows, metricKey)
  for (const r of [...metricRows, ...zeros]) {
    if (r.dim === '') continue
    if (r.dim === 'total') {
      if (opts.keepTotal) acc.set(`${r.day} total ${r.source}`, { ...r })
      continue
    }
    const group = dimToGroup.get(r.dim) ?? 'other'
    const key = `${r.day} ${group} ${r.source}`
    const prev = acc.get(key)
    if (prev) {
      prev.value = round4(prev.value + r.value)
      if (r.estimated) prev.estimated = round4((prev.estimated ?? 0) + r.estimated)
    } else {
      acc.set(key, { ...r, dim: group })
    }
  }
  if (CLOSED_DIM_SETS[metricKey]?.anchor === 'total') {
    // Closed metric: every declared group (and 'other') is known-zero on an anchored day.
    const anchors = metricRows.filter((r) => r.dim === 'total' && r.source === 'app')
    for (const a of anchors) {
      for (const g of [...Object.keys(groups), 'other']) {
        const key = `${a.day} ${g} app`
        if (!acc.has(key)) acc.set(key, { day: a.day, metric_key: metricKey, dim: g, value: 0, source: 'app' })
      }
    }
  }
  return [...acc.values()]
}

/** Running sum per dim over wide stacked rows. Null days contribute 0 and the
 *  cumulative value CARRIES (a cumulative count of observed events is defined
 *  on every day) — this is the one shape where nulls become numbers. A dim's
 *  estimated part accumulates too (`${dim}__est`, once it is non-zero). */
export function cumulateStacked(
  wideRows: StackedRow[], dims: string[],
): Array<{ day: string } & Record<string, number>> {
  const running: Record<string, number> = {}
  const runningEst: Record<string, number> = {}
  const flagged: Record<string, boolean> = {}
  for (const d of dims) { running[d] = 0; runningEst[d] = 0; flagged[d] = false }
  return wideRows.map((row) => {
    const out: { day: string } & Record<string, number> = { day: row.day } as never
    for (const d of dims) {
      running[d] = round4(running[d] + (row[d] ?? 0))
      out[d] = running[d]
      if (stackedHasEstimate(row, d)) {
        flagged[d] = true
        runningEst[d] = round4(runningEst[d] + stackedEstimated(row, d))
      }
      if (flagged[d]) out[estKey(d)] = runningEst[d]
    }
    return out
  })
}

/**
 * Bucket a DAILY era series to week/month, aggregating each era channel over
 * its own observed days ('sum' for flows, 'avg' rounded to 2dp for stocks —
 * matching `bucketByGranularity`). Null when the era was never observed in
 * the bucket; 'day' is a no-op.
 *
 * This exists for DERIVED series (a diff, a net): those must be computed
 * day-by-day FIRST and bucketed after. Bucketing each side independently and
 * then diffing subtracts aggregates taken over DIFFERENT observed-day sets —
 * e.g. May 2026's IDOF gap read authorized averaged over 31 days minus
 * deployed averaged over the 2 days it was measured, a number no single day
 * ever had. A per-day diff is only defined where both sides were observed,
 * so its bucket aggregate can't mix observation windows.
 *
 * Estimates: a channel's `estimated` sums (or averages) over the same observed
 * days as its value, and its flag is set when ANY day's did. Buckets carry
 * observedDays (days with data in any era) / totalDays (the bucket's span) and
 * the sum of the days' awaitingDays.
 */
export function bucketEraPoints(
  points: EraPoint[],
  granularity: Granularity,
  aggregate: 'sum' | 'avg',
): EraPoint[] {
  if (granularity === 'day') return points
  const bucketStart = granularity === 'week' ? weekStart : monthStart
  const order: string[] = []
  const groups = new Map<string, EraPoint[]>()
  for (const p of points) {
    const bucket = bucketStart(p.day)
    let list = groups.get(bucket)
    if (!list) {
      list = []
      groups.set(bucket, list)
      order.push(bucket)
    }
    list.push(p)
  }
  return order.map((day) => {
    const group = groups.get(day)!
    const out = newPoint(day)
    for (const era of ERA_KEYS) {
      const observed = group.filter((p) => p[era] !== null)
      if (observed.length === 0) continue
      const sum = observed.reduce((a, p) => a + (p[era] as number), 0)
      out[era] = aggregate === 'sum' ? round4(sum) : Math.round((sum / observed.length) * 100) / 100
      if (observed.some((p) => p.hasEstimate?.[era])) {
        const estSum = observed.reduce((a, p) => a + (p.estimated?.[era] ?? 0), 0)
        setEraEstimate(out, era, aggregate === 'sum' ? round4(estSum) : Math.round((estSum / observed.length) * 100) / 100)
      }
    }
    out.observedDays = group.filter((p) => ERA_KEYS.some((e) => p[e] !== null)).length
    out.totalDays = bucketLength(day, granularity)
    const awaiting = group.reduce((a, p) => a + (p.awaitingDays ?? 0), 0)
    if (awaiting > 0) out.awaitingDays = awaiting
    return out
  })
}

/** Bucket meta for a point derived from several inputs: totalDays from the
 *  first input that has it, awaitingDays from the worst input, and observedDays
 *  the weakest input's ('min' — a difference needs every side) or the widest
 *  input's ('max' — a sum needs any; a lower bound when the terms observe
 *  different days). */
export function carryEraMeta(
  out: EraPoint, inputs: Array<EraPoint | undefined>, observedMode: 'min' | 'max',
): void {
  const present = inputs.filter((p): p is EraPoint => !!p)
  const observed = present.map((p) => p.observedDays).filter((n): n is number => n !== undefined)
  const total = present.map((p) => p.totalDays).find((n): n is number => n !== undefined)
  if (observed.length > 0) out.observedDays = observedMode === 'min' ? Math.min(...observed) : Math.max(...observed)
  if (total !== undefined) out.totalDays = total
  const awaiting = Math.max(0, ...present.map((p) => p.awaitingDays ?? 0))
  if (awaiting > 0) out.awaitingDays = awaiting
}

/** in.total − out.total per era; null unless BOTH sides have a value in that
 *  era for the bucket (a net computed from half the data would be a lie).
 *  The estimate flag is set when either side has one; `estimated` is the signed
 *  difference of the two estimated parts (so value − estimated is the exact net). */
export function netSeries(inPoints: EraPoint[], outPoints: EraPoint[]): EraPoint[] {
  const outByDay = new Map(outPoints.map((p) => [p.day, p]))
  return inPoints.map((p) => {
    const o = outByDay.get(p.day)
    const net = newPoint(p.day)
    for (const era of ERA_KEYS) {
      const a = p[era]
      const b = o?.[era] ?? null
      if (a === null || b === null) continue
      net[era] = round4(a - b)
      const ea = eraEstimate(p, era)
      const eb = o ? eraEstimate(o, era) : { estimated: 0, hasEstimate: false }
      if (ea.hasEstimate || eb.hasEstimate) setEraEstimate(net, era, round4(ea.estimated - eb.estimated))
    }
    carryEraMeta(net, [p, o], 'min')
    return net
  })
}

/** Era-aware sum for KPI tiles: era-dedupes then sums one (metric, dim) over
 *  [from, to] — returning null when the range has NO rows at all for it
 *  (absent ≠ zero applies to tiles too), and the estimated part of the sum
 *  (+ `hasEstimate`) otherwise. A closed dim on a day whose total exists counts
 *  as a real 0 (so a quiet range sums to 0, not null). */
export function sumKpiStat(
  rows: StatRow[], metricKey: string, dim: string, from: string, to: string,
): (StatValue & { value: number }) | null {
  const hits = rows.filter(
    (r) => r.metric_key === metricKey && r.dim === dim && r.day >= from && r.day <= to,
  )
  if (isClosedDim(metricKey, dim)) {
    hits.push(...closedDimZeroRows(zeroContext(rows, metricKey, from, to), metricKey, [dim]))
  }
  const picked = pickEraRows(hits)
  if (picked.length === 0) return null
  return {
    value: round4(picked.reduce((s, r) => s + r.value, 0)),
    estimated: round4(picked.reduce((s, r) => s + (r.estimated ?? 0), 0)),
    hasEstimate: picked.some((r) => (r.estimated ?? 0) > 0),
  }
}

/** `sumKpiStat`'s number — null when the range has no rows at all. */
export function sumKpi(
  rows: StatRow[], metricKey: string, dim: string, from: string, to: string,
): number | null {
  return sumKpiStat(rows, metricKey, dim, from, to)?.value ?? null
}

/** Latest observed value of a STOCK metric dim within [from, to], with its
 *  day — null when never observed in range. */
export function latestKpi(
  rows: StatRow[], metricKey: string, dim: string, from: string, to: string,
): { day: string; value: number } | null {
  let best: StatRow | null = null
  for (const r of pickEraRows(rows)) {
    if (r.metric_key !== metricKey || r.dim !== dim || r.day < from || r.day > to) continue
    if (!best || r.day > best.day) best = r
  }
  return best ? { day: best.day, value: best.value } : null
}

/** Single display value for one EraPoint — the value a table cell or
 *  sparkline point should show when multiple eras coexist on the same day.
 *  Priority: app > sheet > manual > ramp. `ramp` (app-source rows before
 *  `reliableFrom`) is deliberately LAST, not second — it's the least
 *  trustworthy era on the page (see coverage.ts's `reliableFrom` doc: the
 *  app was live but not actually in use yet), so it must never win over a
 *  same-day sheet number or a deliberate manual entry. It only surfaces when
 *  nothing else does — the ramp era's whole point is to be visible as a
 *  muted line on the chart, not to leak into a merged single value. */
export function mergeVal(p: EraPoint): number | null {
  return p.app ?? p.sheet ?? p.manual ?? p.ramp
}

/** `mergeVal` with the estimate of the era it picked: value null (estimated 0,
 *  hasEstimate false) when the point has no data in any era. Use this for any
 *  cell, tile or table column that shows a point's single value. */
export function mergeStat(p: EraPoint): StatValue {
  const era = mergeEra(p)
  if (!era) return noStat()
  return { value: p[era], ...eraEstimate(p, era) }
}

/** 'app' / 'sheet' / 'manual' / 'app (ramp)' for one EraPoint, matching
 *  whichever field `mergeVal` picked — same priority order, so a table's
 *  Source column always names the era its Value column actually shows.
 *  '' (not null) when the point has no data in any era, so callers can use
 *  it directly as a table cell without an extra null check. */
export function sourceLabel(p: EraPoint): string {
  if (p.app !== null) return 'app'
  if (p.sheet !== null) return 'sheet'
  if (p.manual !== null) return 'manual'
  if (p.ramp !== null) return 'app (ramp)'
  return ''
}

/** Null-safe sum: null only when EVERY input is null; otherwise sums the
 *  non-null values, treating a null sibling as 0 once at least one has a
 *  real value. "Absent ≠ zero" applied to an N-way sum — e.g. a KPI tile
 *  totalling resigned + dismissed + awol_notice, where any one of the three
 *  metrics can legitimately have no rows in range without the whole total
 *  collapsing to a fake zero. */
export function sumOrNull(values: Array<number | null>): number | null {
  const nonNull = values.filter((v): v is number => v !== null)
  return nonNull.length === 0 ? null : round4(nonNull.reduce((a, b) => a + b, 0))
}

/** `sumOrNull` over StatValues: null only when every input is null / has no
 *  value; otherwise the sum, its estimated parts, and `hasEstimate` when ANY
 *  contributing input had one (D7). */
export function sumStats(values: Array<StatValue | null>): StatValue | null {
  const present = values.filter((v): v is StatValue & { value: number } => v !== null && v.value !== null)
  if (present.length === 0) return null
  return {
    value: round4(present.reduce((a, v) => a + v.value, 0)),
    estimated: round4(present.reduce((a, v) => a + v.estimated, 0)),
    hasEstimate: present.some((v) => v.hasEstimate),
  }
}

/** Element-wise `sumOrNull` across parallel daily sparklines — e.g. summing
 *  a resigned + dismissed + awol_notice sparkline into one "exits" line.
 *  Inputs are assumed equal-length (all built from the same [from, to] via
 *  `sparkline()`); an index past the end of a shorter array reads as null
 *  for that sparkline, same as a genuinely absent day would. */
export function sumSparklines(sparks: Array<Array<number | null>>): Array<number | null> {
  const len = sparks[0]?.length ?? 0
  const out: Array<number | null> = []
  for (let i = 0; i < len; i++) out.push(sumOrNull(sparks.map((s) => s[i] ?? null)))
  return out
}

/** Element-wise `sumStats` across parallel `sparklineStat` arrays — the exits
 *  sparkline with its estimate flags. A day with no data in any input is
 *  `{ value: null, estimated: 0, hasEstimate: false }`. */
export function sumSparklineStats(sparks: StatValue[][]): StatValue[] {
  const len = sparks[0]?.length ?? 0
  const out: StatValue[] = []
  for (let i = 0; i < len; i++) out.push(sumStats(sparks.map((s) => s[i] ?? null)) ?? noStat())
  return out
}

/** Daily sparkline values (nulls preserved) for one (metric, dim).
 *  `reliableFrom` — pass `coverageFor(key)?.reliableFrom` so app-era rows
 *  before it are split into `ramp` and lose to a same-day sheet/manual
 *  value via `mergeVal`, instead of always winning as a raw `app` read.
 *  Omit it to keep every app row unsplit (app wins whenever present) — the
 *  right default when the caller's [from, to] never reaches back before a
 *  metric's ramp era. */
export function sparkline(
  rows: StatRow[], metricKey: string, dim: string, from: string, to: string,
  reliableFrom?: string | null,
): Array<number | null> {
  return buildEraSeries(rows, metricKey, dim, { from, to, granularity: 'day', reliableFrom }).map(mergeVal)
}

/** `sparkline` with each day's estimate (`mergeStat`): same days, same values,
 *  plus which of them are ≈. */
export function sparklineStat(
  rows: StatRow[], metricKey: string, dim: string, from: string, to: string,
  reliableFrom?: string | null,
): StatValue[] {
  return buildEraSeries(rows, metricKey, dim, { from, to, granularity: 'day', reliableFrom }).map(mergeStat)
}
