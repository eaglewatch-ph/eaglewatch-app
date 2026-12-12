// lib/experience/trend-clip.ts
// Outlier clipping for the 12-month Gained-vs-Lost trend. The one-time
// 2026-05-27 episode backfill closed ~4.4k historical exits in a single
// month (−5,855 yrs), which stretches a linear y-axis to the point where
// every other month (±100 yrs) is invisible. Clipping is generic (no
// hardcoded dates): a month is clipped only when it dwarfs the rest of the
// series, the bar renders at the axis edge, and the tooltip/caption carry
// the actual value — honest about the spike without sacrificing the chart.
import type { TrendPoint } from './types'

export type ClippedTrend = {
  /** gained/lost/net clipped to ±cap (rows referentially reused when cap is null). */
  rows: TrendPoint[]
  /** The bar values that were clipped, with their actual magnitudes. */
  clipped: { month: string; field: 'gained' | 'lost'; actual: number }[]
  /** Axis cap magnitude, or null when nothing needed clipping. */
  cap: number | null
}

/** The clipped set must be separated from everything kept by a clean 4× GAP
 *  (smallest clipped > 4× largest kept) AND clear the 50-yr absolute floor
 *  (small-workforce churn never clips). A gap rule — rather than a median or
 *  top-vs-next baseline — survives both failure modes we tested against:
 *  a median baseline over-clips here because gained-years are inherently tiny
 *  (fresh hires bring ~0 yrs, dragging the median down), and a top-vs-next
 *  rule lets two spikes protect each other (−5,855 backfill + a real −1,500
 *  mass exit). */
const OUTLIER_RATIO = 4
const OUTLIER_FLOOR_YEARS = 50
const CAP_PADDING = 1.2
/** If more than a third of the values are "outliers", spikes ARE the shape —
 *  clipping would misrepresent the series, so don't. */
const MAX_OUTLIER_SHARE = 1 / 3

export function clipTrendOutliers(rows: TrendPoint[]): ClippedTrend {
  const magnitudes = rows
    .flatMap(r => [Math.abs(r.gained), Math.abs(r.lost)])
    .filter(v => v > 0)
    .sort((a, b) => b - a)
  if (magnitudes.length < 2) return { rows, clipped: [], cap: null }

  // Smallest k (clip count) whose bottom member still clears the gap+floor
  // against the largest kept value.
  const maxK = Math.floor(magnitudes.length * MAX_OUTLIER_SHARE)
  let k = 0
  for (let i = 1; i <= maxK; i++) {
    if (magnitudes[i - 1] > Math.max(OUTLIER_RATIO * magnitudes[i], OUTLIER_FLOOR_YEARS)) { k = i; break }
  }
  if (k === 0) return { rows, clipped: [], cap: null }

  const threshold = magnitudes[k] // largest kept magnitude
  // Round the padded cap up to a "nice" axis number (1/2/2.5/5 × 10^n) so the
  // clipped domain produces round ticks instead of e.g. ±112.
  const cap = niceCeil(threshold * CAP_PADDING)

  const clipped: ClippedTrend['clipped'] = []
  const out = rows.map(r => {
    let { gained, lost } = r
    if (Math.abs(gained) > threshold) {
      clipped.push({ month: r.month, field: 'gained', actual: gained })
      gained = cap
    }
    if (Math.abs(lost) > threshold) {
      clipped.push({ month: r.month, field: 'lost', actual: lost })
      lost = cap
    }
    const net = Math.max(-cap, Math.min(cap, r.net))
    return { month: r.month, gained, lost, net }
  })
  return { rows: out, clipped, cap }
}

/** Smallest value ≥ v of the form 1/2/2.5/5 × 10^n. */
function niceCeil(v: number): number {
  if (v <= 0) return 0
  const exp = Math.floor(Math.log10(v))
  const base = Math.pow(10, exp)
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (m * base >= v) return m * base
  }
  return 10 * base
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** '2026-05' → "May '26" (axis ticks / captions; pure string math, tz-safe). */
export function monthTick(month: string): string {
  const m = Number(month.slice(5, 7))
  const name = MONTHS[m - 1]
  return name ? `${name} '${month.slice(2, 4)}` : month
}

/** Rows with every clipped-outlier month removed entirely (bar + net point) —
 *  the "Hide outlier months" view. Unchanged input returned by reference. */
export function dropClippedMonths(rows: TrendPoint[], clip: ClippedTrend): TrendPoint[] {
  if (clip.clipped.length === 0) return rows
  const hidden = new Set(clip.clipped.map(c => c.month))
  return rows.filter(r => !hidden.has(r.month))
}
