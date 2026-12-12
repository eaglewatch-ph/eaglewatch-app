// lib/dashboard/health/share.ts
// Share-of-total percentages for the health cards' chart tooltips.
// Pure + dependency-free on purpose: imported by a 'use client' chart
// (HealthBarChart.impl) as well as by server-rendered cards.

/**
 * `count` as a percentage of `total`, rounded to one decimal.
 *
 * Returns **null** — not 0 — when the denominator can't support a share
 * (zero/negative total, or a non-finite input). Callers omit the row key
 * entirely on null so the tooltip drops the line rather than printing a
 * confident "0%", which would read as "this band is empty" when the truth
 * is "we can't say". Same convention as the Experience early-attrition rate.
 *
 * A genuine zero numerator over a real denominator DOES return 0 — that
 * band really is empty, and saying so is correct.
 */
export function sharePct(count: number, total: number): number | null {
  if (!Number.isFinite(count) || !Number.isFinite(total)) return null
  if (total <= 0) return null
  return Number(((count / total) * 100).toFixed(1))
}

/**
 * Sum of a stacked row's series values — the denominator for a per-segment
 * share when the caller has NOT precomputed one (Attrition Mix: 5 series,
 * one row per month).
 *
 * Returns null when no key on the row holds a finite number, so a malformed
 * row yields "no share line" rather than a 0 denominator. Non-numeric and
 * missing keys are skipped, not coerced — `Number(undefined)` is NaN and
 * would poison the whole sum.
 */
export function sumSeriesValues(
  row: Record<string, unknown> | undefined,
  keys: readonly string[],
): number | null {
  if (!row) return null
  let sum = 0
  let sawNumber = false
  for (const key of keys) {
    const v = row[key]
    if (typeof v === 'number' && Number.isFinite(v)) {
      sum += v
      sawNumber = true
    }
  }
  return sawNumber ? sum : null
}
