// Pure shaping helpers for Deployment Statistics — no supabase, no React,
// vitest-covered (see shape.test.ts, colocated per the doc201/due-by-month
// pattern). Only imports from ./types and lib/datetime/pht are allowed here.

import type { Granularity, StatRow, StatSource } from './types'
import { addMonthsPHT, diffDaysPHT, mondayOfWeekPHT } from '@/lib/datetime/pht'

// ── Import estimates (D5/D7/D8 of docs/brainstorms/2026-10-30-stats-import-days-design.md) ──
// The weekly roster import spreads each change it finds over the days since the
// previous import. A row's `estimated` is the part of `value` that came from
// that spread (an exact multiple of 0.0001; 0 = exact). Every SHAPED value that
// can contain one carries it:
//   - rows / bucket rows / group sums: `estimated` (+ `hasEstimate` on buckets)
//     are SUMS of non-negative parts, so "has an estimate" is just estimated > 0;
//   - derived values (a net, a difference, a cell) are signed, so presence is a
//     separate flag — `hasEstimate` — and `estimated` is the signed combination
//     (value − estimated is the exact part). An estimated 0.5 in minus an
//     estimated 0.5 out is a net 0 that is STILL ≈ (hasEstimate true, estimated 0).
// Exact data keeps its old shape byte for byte: estimate fields are only emitted
// when something in the input carries one.

/** A shaped number with its import-estimate provenance. `value` is null when
 *  nothing was observed (absent ≠ zero). */
export type StatValue = {
  value: number | null
  /** Part of `value` that is spread from a roster import. Signed for derived
   *  values (`value − estimated` is the exact part); 0 when exact. */
  estimated: number
  /** true when ANY input behind `value` carried an estimate — a flag, not a sign. */
  hasEstimate: boolean
}

/** Round to 4 decimals (the estimate unit is 0.0001). Kills float drift from
 *  summing many 0.0001-multiples; exact for every value the page shows. */
export function round4(n: number): number {
  const r = Math.round(n * 10000) / 10000
  return r === 0 ? 0 : r // never -0
}

/** Calendar days a bucket spans: 1 / 7 / the month's length (28–31). */
export function bucketLength(bucketStart: string, granularity: Granularity): number {
  if (granularity === 'day') return 1
  if (granularity === 'week') return 7
  return diffDaysPHT(bucketStart, addMonthsPHT(bucketStart, 1))
}

/** One row of `bucketByGranularity`. Week/month buckets also say how much of
 *  the bucket the number covers; day rows are returned as they came. */
export type BucketRow = StatRow & {
  /** true when any row in the bucket carried an import estimate. Omitted when none did. */
  hasEstimate?: boolean
  /** Distinct days in the bucket that had a row. Week/month buckets only. */
  observedDays?: number
  /** Calendar days the bucket spans (7, or the month's length). Week/month buckets only. */
  totalDays?: number
}

/** Aggregate mode for `bucketByGranularity`. `defaultAggregateFor` (in
 *  ./coverage) only ever picks 'sum' or 'avg' automatically — 'last' is
 *  available for callers who explicitly want the bucket's final reading
 *  (e.g. an end-of-period snapshot) rather than a sum or average. */
export type AggregateMode = 'sum' | 'avg' | 'last'

function byDayMetricDimSource(a: StatRow, b: StatRow): number {
  return (
    a.day.localeCompare(b.day) ||
    a.metric_key.localeCompare(b.metric_key) ||
    a.dim.localeCompare(b.dim) ||
    a.source.localeCompare(b.source)
  )
}

/**
 * Long → wide for a whole day's rows: one object per distinct day (ascending),
 * with `${metric_key}.${dim}` -> value keys for every row that day.
 *
 * When `opts.source` is given, only that source's rows are used, and days
 * that have no matching rows after filtering do NOT appear in the output.
 *
 * NOTE: without a source filter, a day that has BOTH a sheet row and an app
 * row for the same (metric_key, dim) collides on the same output key — the
 * later row in `rows` wins. Callers that need to compare eras for the same
 * metric side-by-side should use `seriesFor` instead, which keys by
 * (day, source) and never collides.
 */
export function pivotByDay(
  rows: StatRow[],
  opts: { source?: StatSource } = {},
): Array<{ day: string } & Record<string, number>> {
  const filtered = opts.source ? rows.filter((r) => r.source === opts.source) : rows

  const byDay = new Map<string, Record<string, number>>()
  for (const r of filtered) {
    let obj = byDay.get(r.day)
    if (!obj) {
      obj = {}
      byDay.set(r.day, obj)
    }
    obj[`${r.metric_key}.${r.dim}`] = r.value
  }

  return [...byDay.keys()]
    .sort()
    .map((day) => ({ day, ...byDay.get(day)! }) as { day: string } & Record<string, number>)
}

/** Sum `value` for one (metric_key, dim) across an inclusive day range.
 *  Sums across ALL sources present in `rows` — callers wanting a single
 *  source should pre-filter `rows` first. Bare 'YYYY-MM-DD' strings compare
 *  lexicographically the same as chronologically, so plain string bounds
 *  are safe here. */
export function sumRange(
  rows: StatRow[],
  metricKey: string,
  dim: string,
  from: string,
  to: string,
): number {
  return rows
    .filter((r) => r.metric_key === metricKey && r.dim === dim && r.day >= from && r.day <= to)
    .reduce((sum, r) => sum + r.value, 0)
}

/** Monday-anchored start of the ISO week containing `day`. Noon-UTC anchored
 *  arithmetic per the repo's date-stability invariant (lib/datetime/pht.ts). */
export function weekStart(day: string): string {
  return mondayOfWeekPHT(day)
}

/** First-of-month start containing `day`. */
export function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`
}

/**
 * Regroups rows into `day` = the bucket's FIRST day (week buckets start
 * Monday, month buckets start on the 1st), aggregating `value` within each
 * (bucket, metric_key, dim, source) group.
 *
 * `granularity: 'day'` is a no-op (rows returned unchanged, sorted).
 *
 * `aggregate` defaults to `'sum'`, which is correct for FLOW metrics (counts
 * of events in the period). For STOCK metrics (point-in-time levels —
 * `guard_balance`, `awol_cases_open_by_seq`, `temporary_out`,
 * `lacking_relievers_4_1`/`_6_1`, `gds_without_dayoff_4_1`) summing a week is
 * meaningless; pass `'avg'` (see `defaultAggregateFor` in ./coverage).
 * Averaged values are rounded to 2 decimal places. `'last'` keeps the
 * bucket's most recent day's reading instead.
 *
 * Week/month buckets also carry `observedDays` / `totalDays` (so a tooltip can
 * say "5 of 7 days have data"), and `estimated` + `hasEstimate` when any input
 * row carried an import estimate — aggregated exactly like `value` (a sum of
 * exact 0.0001-multiples, so a window that was split across a month boundary
 * still adds back to its exact total).
 */
export function bucketByGranularity(
  rows: StatRow[],
  granularity: Granularity,
  aggregate: AggregateMode = 'sum',
): BucketRow[] {
  if (granularity === 'day') return [...rows].sort(byDayMetricDimSource)

  // Group key uses a NUL separator (written as the escape, so the file stays
  // plain text for grep and friends): `dim` is often the empty string, so a
  // space- or dash-joined key could not be split back apart unambiguously.
  const bucketStart = granularity === 'week' ? weekStart : monthStart
  const groups = new Map<string, StatRow[]>()
  for (const r of rows) {
    const bucket = bucketStart(r.day)
    const key = `${bucket}\u0000${r.metric_key}\u0000${r.dim}\u0000${r.source}`
    const list = groups.get(key)
    if (list) list.push(r)
    else groups.set(key, [r])
  }

  const out: BucketRow[] = []
  for (const [key, group] of groups) {
    const [bucket, metric_key, dim, source] = key.split('\u0000') as [string, string, string, StatSource]
    let value: number
    let estimated: number
    // Flag from the INPUTS, not the rounded sum: an average can round its
    // estimated share to 0 and the bucket is still ≈. 'last' reads one row only.
    let flagged: boolean
    if (aggregate === 'sum') {
      value = round4(group.reduce((sum, r) => sum + r.value, 0))
      estimated = round4(group.reduce((sum, r) => sum + (r.estimated ?? 0), 0))
      flagged = group.some((r) => (r.estimated ?? 0) > 0)
    } else if (aggregate === 'avg') {
      const sum = group.reduce((s, r) => s + r.value, 0)
      value = Math.round((sum / group.length) * 100) / 100
      const estSum = group.reduce((s, r) => s + (r.estimated ?? 0), 0)
      estimated = Math.round((estSum / group.length) * 100) / 100
      flagged = group.some((r) => (r.estimated ?? 0) > 0)
    } else {
      // 'last': the group member with the latest `day` wins.
      const latest = [...group].sort((a, b) => a.day.localeCompare(b.day)).at(-1)!
      value = latest.value
      estimated = latest.estimated ?? 0
      flagged = estimated > 0
    }
    const bucketRow: BucketRow = {
      day: bucket, metric_key, dim, source, value,
      observedDays: new Set(group.map((r) => r.day)).size,
      totalDays: bucketLength(bucket, granularity),
    }
    if (flagged) {
      bucketRow.estimated = estimated
      bucketRow.hasEstimate = true
    }
    out.push(bucketRow)
  }

  return out.sort(byDayMetricDimSource)
}

/**
 * Long -> wide for a single metric: one object per (day, source) pair, with
 * a key per requested `dim` present in the data. Splitting by source (not
 * just day) lets a chart render the sheet and app eras as distinct series
 * even on days where both happen to exist.
 */
export function seriesFor(
  rows: StatRow[],
  metricKey: string,
  dims: string[],
): Array<{ day: string; source: StatSource } & Record<string, number>> {
  const dimSet = new Set(dims)
  const filtered = rows.filter((r) => r.metric_key === metricKey && dimSet.has(r.dim))

  const byKey = new Map<string, { day: string; source: StatSource } & Record<string, number>>()
  for (const r of filtered) {
    const key = `${r.day}\u0000${r.source}`
    let obj = byKey.get(key)
    if (!obj) {
      obj = { day: r.day, source: r.source } as { day: string; source: StatSource } & Record<string, number>
      byKey.set(key, obj)
    }
    obj[r.dim] = r.value
  }

  return [...byKey.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || a.source.localeCompare(b.source),
  )
}
