// lib/manhour/period-snapshot-pure.ts
// Pure helpers for the manhour-period-snapshot cron. computeBilledHours is a
// faithful copy of the loop in lib/detachment-health/period-delta.ts (the
// canonical IDOF billed math) — permanent-baseline rows only, DOW counts ×
// hours_per_day, DS/NS clamped ≥0 independently per date. Keep the two in sync.

import { eachDayPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { halfMonthKey, halfMonthStart, halfMonthEnd, enumerateHalfMonths, defaultWindow } from '@/lib/manhour/crosscheck-trend'

export type BilledIdofRow = {
  request_type: 'increase' | 'decrease'
  start_date: string | null
  end_date: string | null
  hours_per_day: number | null
  [dowKey: string]: unknown
}

const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

export function computeBilledHours(rows: BilledIdofRow[], periodStart: string, periodEnd: string): number {
  let billedHrs = 0
  for (const date of eachDayPHT(periodStart, periodEnd)) {
    const dow = dayOfWeekPHT(date) // 0=Sun..6=Sat
    const dsKey = DS_DOW_KEYS[dow]
    const nsKey = NS_DOW_KEYS[dow]
    let dsForDate = 0
    let nsForDate = 0
    for (const r of rows) {
      if (r.start_date && date < r.start_date) continue
      if (r.end_date && date > r.end_date) continue
      const sign = r.request_type === 'increase' ? 1 : -1
      const hpd = Number(r.hours_per_day ?? 8)
      dsForDate += sign * Number(r[dsKey] ?? 0) * hpd
      nsForDate += sign * Number(r[nsKey] ?? 0) * hpd
    }
    billedHrs += Math.max(0, dsForDate) + Math.max(0, nsForDate)
  }
  return Math.round(billedHrs * 10) / 10
}

/** Raw (unclamped) signed DS/NS hours contributed by `rows` on `date` — the
 *  same per-row sum `computeBilledHours` clamps to ≥0 immediately after
 *  building it. Shared by computeTemporaryHoursByShift so the permanent side
 *  of its clamp(perm+temp) − clamp(perm) formula is computed identically to
 *  what feeds billed_hours. */
function sumSignedForDate(rows: BilledIdofRow[], date: string, dsKey: string, nsKey: string): { ds: number; ns: number } {
  let ds = 0
  let ns = 0
  for (const r of rows) {
    if (r.start_date && date < r.start_date) continue
    if (r.end_date && date > r.end_date) continue
    const sign = r.request_type === 'increase' ? 1 : -1
    const hpd = Number(r.hours_per_day ?? 8)
    ds += sign * Number(r[dsKey] ?? 0) * hpd
    ns += sign * Number(r[nsKey] ?? 0) * hpd
  }
  return { ds, ns }
}

/**
 * Signed "authorised temporary hours" — augmentation (tenant-paid, positive)
 * or temporary reduction (negative) — for the SAME period a billed figure
 * covers, kept as a SEPARATE number from billed_hours per the 2026-09-24
 * owner decision: augmentation/temporary-reduction must never be folded into
 * "billed" (permanent-only, the client's standing contract).
 *
 * Per shift per date the delta is `clamp(perm+temp, 0) − clamp(perm, 0)`, NOT
 * a plain signed sum of the temporary rows. Why: billed_hours is itself
 * clamp(perm, 0) per shift per date (computeBilledHours), so this delta is
 * exactly "what billed_hours would become if temporary lines counted" minus
 * "what it actually is" — which is the number a deviation verdict can add
 * straight onto billed_hours to get a perm+temp comparison. It also gives the
 * one behaviour the owner asked for explicitly: a temporary reduction can
 * subtract at most the permanent authorization for that shift/date — it can
 * never drive the effective authorization negative, however large the
 * decrease line is (clamp(perm+temp,0) bottoms out at 0, so the delta bottoms
 * out at −perm). A plain sum of temporary rows would have no such floor and
 * could make "authorized" go negative.
 *
 * `permRows` / `tempRows` are pre-filtered by the caller (post_type =
 * 'permanent' / 'temporary' respectively) — this function does not read
 * post_type itself, it just knows which list plays which role.
 */
export function computeTemporaryHoursByShift(
  permRows: BilledIdofRow[],
  tempRows: BilledIdofRow[],
  periodStart: string,
  periodEnd: string,
): { ds: number; ns: number; total: number } {
  let dsDelta = 0
  let nsDelta = 0
  for (const date of eachDayPHT(periodStart, periodEnd)) {
    const dow = dayOfWeekPHT(date) // 0=Sun..6=Sat
    const dsKey = DS_DOW_KEYS[dow]
    const nsKey = NS_DOW_KEYS[dow]
    const perm = sumSignedForDate(permRows, date, dsKey, nsKey)
    const temp = sumSignedForDate(tempRows, date, dsKey, nsKey)
    dsDelta += Math.max(0, perm.ds + temp.ds) - Math.max(0, perm.ds)
    nsDelta += Math.max(0, perm.ns + temp.ns) - Math.max(0, perm.ns)
  }
  const ds = Math.round(dsDelta * 10) / 10
  const ns = Math.round(nsDelta * 10) / 10
  return { ds, ns, total: Math.round((dsDelta + nsDelta) * 10) / 10 }
}

/** Total-only convenience wrapper around computeTemporaryHoursByShift — the
 *  shape the manhour_period_totals snapshot (one number per detachment per
 *  period, mirroring billed_hours/actual_hours) and getDetachmentManhourDeltaPeriod
 *  (a single delta headline) both want. Duplicated in
 *  lib/detachment-health/period-delta.ts — keep in sync. */
export function computeTemporaryHours(
  permRows: BilledIdofRow[],
  tempRows: BilledIdofRow[],
  periodStart: string,
  periodEnd: string,
): number {
  return computeTemporaryHoursByShift(permRows, tempRows, periodStart, periodEnd).total
}

export type TemporaryBackfillGroup = { period_start: string; temporary_hours: number; detachment_ids: string[] }

/**
 * Backfill plan for manhour_period_totals rows whose temporary_hours is NULL —
 * the "not computed yet" marker every row that predates 20260924130000
 * carries. Computes ONLY temporary_hours (billed/actual on those rows are left
 * exactly as they are) and does so for EVERY such row, active detachment or
 * not: the trend card sums all snapshot rows, so a row for a site that went
 * inactive after it was snapshotted would otherwise read 0 forever (the main
 * cron pass only rewrites active detachments). Grouped by (period_start,
 * value) so the writer can issue one UPDATE per group instead of one per row —
 * nearly every row resolves to 0.
 *
 * `permByDet` / `tempByDet` must cover the rows' periods; the cron's IDOF
 * reads span the whole trailing-8 window, the same window these rows come from.
 */
export function planTemporaryBackfill(
  nullRows: { detachment_id: string; period_start: string }[],
  permByDet: Map<string, BilledIdofRow[]>,
  tempByDet: Map<string, BilledIdofRow[]>,
): TemporaryBackfillGroup[] {
  const groups = new Map<string, TemporaryBackfillGroup>()
  for (const r of nullRows) {
    const periodEnd = halfMonthEnd(halfMonthKey(r.period_start))
    const value = computeTemporaryHours(permByDet.get(r.detachment_id) ?? [], tempByDet.get(r.detachment_id) ?? [], r.period_start, periodEnd)
    const key = `${r.period_start}|${value}`
    const g = groups.get(key) ?? { period_start: r.period_start, temporary_hours: value, detachment_ids: [] }
    g.detachment_ids.push(r.detachment_id)
    groups.set(key, g)
  }
  return [...groups.values()]
}

/** Buckets to (re)compute this run: always current + previous (DTR backfills
 *  land late), plus any trailing-8 bucket with no rows yet (self-heal; the
 *  first run backfills all 8). existingStarts = period_start date strings.
 *  (Rows that exist but predate temporary_hours are filled separately by
 *  planTemporaryBackfill, without rewriting their billed/actual figures.) */
export function pickTargetBuckets(today: string, existingStarts: Set<string>): string[] {
  const currentKey = halfMonthKey(today)
  const { fromKey } = defaultWindow(currentKey, 8)
  const allKeys = enumerateHalfMonths(fromKey, currentKey)
  const prevKey = allKeys.length >= 2 ? allKeys[allKeys.length - 2] : null
  return allKeys.filter(
    k => k === currentKey || k === prevKey || !existingStarts.has(halfMonthStart(k)),
  )
}
