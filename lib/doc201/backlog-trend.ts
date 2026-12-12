// lib/doc201/backlog-trend.ts
//
// Pure burn-down math for the Overview "expired backlog trend" block: an
// ordinary least-squares fit of committed-import expired totals against their
// file dates, extended forward to the date the fitted line reaches zero.
//
// There is deliberately no manually-set target date (a Settings-stored goal is
// out of scope) — the projected clearance path IS the goal line. When the fit
// is flat or rising there is no honest date to show, so we say so instead of
// extrapolating a negative slope that does not exist.
//
// A slope is only half the question, though: a fit over a handful of imports a
// few days apart is arithmetically valid and epistemically worthless, because
// the clearance date it implies sits months beyond the window that produced it.
// Shipping that as a verdict is how the Overview ended up asserting "Backlog is
// not shrinking" (this fit, over 3 imports across 7 days) directly above the
// capacity planner's "Backlog is shrinking" (a forward what-if at the clinic's
// entered weekly capacity) — two sentences that read as a contradiction because
// one of them was never entitled to speak. Below the thresholds we report the
// window instead of a verdict; the sparkline and the vs-previous delta stay,
// since those are observations rather than claims about the future.
//
// No Supabase, no React — vitest-covered (due-by-month.ts sibling pattern).

import { diffDaysPHT, addDaysPHT } from '@/lib/datetime/pht'

export interface BacklogPoint {
  /** 'YYYY-MM-DD' — the batch's file_date (fallback: PHT date of imported_at). */
  date: string
  total: number
  /** ISO timestamp the batch was committed. Optional, but supply it whenever
   *  two batches can share a `date`: `file_date` is the list's own as-of date,
   *  and HR has twice exported the same as-of date weeks apart (prod holds two
   *  imports stamped 2026-07-23, committed 07-27 and 08-05). Without it those
   *  points keep whatever order the caller handed over — which for the Overview
   *  is `imported_at DESC`, i.e. backwards. */
  importedAt?: string
}

/** Milliseconds since epoch, or 0 when absent/unparsable — so a missing
 *  `importedAt` degrades to "no opinion" (stable order) rather than to NaN,
 *  which would make the comparator itself incoherent. */
function importedAtMs(p: BacklogPoint): number {
  const t = p.importedAt ? Date.parse(p.importedAt) : NaN
  return Number.isFinite(t) ? t : 0
}

/** Chronological order for backlog points: by as-of date, then by when the
 *  batch was actually committed. Exported because the Overview card sorts its
 *  own copy (it reads `points[n-1]` / `points[n-2]` for the vs-previous delta
 *  and draws the sparkline in array order) and the two must not disagree. */
export function compareBacklogPoints(a: BacklogPoint, b: BacklogPoint): number {
  return a.date.localeCompare(b.date) || importedAtMs(a) - importedAtMs(b)
}

/**
 * `clears` / `not-shrinking` are verdicts the fit is entitled to state;
 * `too-early` means the window is too thin to state either one.
 */
export type BacklogVerdict = 'clears' | 'not-shrinking' | 'too-early'

export interface BacklogProjection {
  verdict: BacklogVerdict
  /** Fitted change in expired docs per calendar day (negative = shrinking). */
  perDay: number
  /** True only for a stated `clears` verdict — never for `too-early`, so a
   *  suppressed trend cannot leak back in as a red/green colour cue. */
  shrinking: boolean
  /** 'YYYY-MM-DD' the fitted line hits zero, or null when not shrinking. */
  clearsOn: string | null
  /** Sentence for the subtext under the sparkline. */
  label: string
  /** Dashed-line series: index 0 is the last ACTUAL value, last is 0.
   *  Empty unless the verdict is `clears`. */
  projected: number[]
  /** Calendar days between the first and last committed import. */
  spanDays: number
  /** Committed imports carrying a total (the points actually fitted). */
  pointCount: number
  /** Distinct `date` values among those points — the x-positions the fit
   *  actually has. Two imports committed the same day sit on top of each
   *  other and add no information about the trend's shape. */
  distinctDates: number
}

/** Distinct import dates required before the fit may state a verdict. Two
 *  positions define a line through themselves and say nothing about the trend
 *  around it — and the check must count DATES, not rows: prod currently holds
 *  3 committed imports of which two share 2026-07-23, so a row count of 3
 *  would wave through what is really a two-point fit. */
export const MIN_TREND_POINTS = 3

/** Calendar days the imports must span before the fit may state a verdict.
 *  Four weeks is the shortest window that covers a full monthly due-cohort —
 *  the cadence the 201 backlog actually moves on — so a shorter one is
 *  measuring import timing, not renewal throughput. */
export const MIN_TREND_SPAN_DAYS = 28

/** How many points to draw along the dashed projection (inclusive of both ends). */
const PROJECTION_STEPS = 6

/** "February 2027" — noon-anchored date-only render (lint:tz idiom). */
function monthYearLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}

/**
 * Least-squares fit of `total` against days-since-first-point.
 * Returns null when there are fewer than two distinct dates (no slope to fit).
 * Input order does not matter — points are sorted chronologically (on a copy;
 * the caller's array is never mutated) before the fit runs, since the base date
 * and "last actual value" both depend on chronological order. Same-date points
 * are ordered by `importedAt`, so the projection anchors on the newest import
 * of the final date rather than on whichever one the caller listed first.
 */
export function projectBacklog(points: BacklogPoint[]): BacklogProjection | null {
  if (points.length < 2) return null
  const sorted = [...points].sort(compareBacklogPoints)
  const base = sorted[0].date
  const xs = sorted.map((p) => diffDaysPHT(base, p.date))
  const ys = sorted.map((p) => p.total)
  const n = xs.length
  const meanX = xs.reduce((a, b) => a + b, 0) / n
  const meanY = ys.reduce((a, b) => a + b, 0) / n

  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY)
    den += (xs[i] - meanX) ** 2
  }
  // All points share one date — the slope is undefined, not zero.
  if (den === 0) return null

  const perDay = num / den
  const lastX = xs[n - 1]
  const lastActual = ys[n - 1]
  const spanDays = diffDaysPHT(base, sorted[n - 1].date)
  const distinctDates = new Set(sorted.map((p) => p.date)).size
  const window = { spanDays, pointCount: n, distinctDates }

  // Too thin to speak. Checked before the slope is read at all, so the
  // suppression is symmetric — a steep fall over one week is withheld on the
  // same grounds as a steep rise, and neither borrows the other's colour.
  if (distinctDates < MIN_TREND_POINTS || spanDays < MIN_TREND_SPAN_DAYS) {
    // Only worth naming when it differs from the import count the card's
    // header already shows — otherwise it reads as a contradiction of it.
    const dateNote = distinctDates < n ? ` (${distinctDates} distinct dates)` : ''
    return {
      ...window,
      verdict: 'too-early',
      perDay,
      shrinking: false,
      clearsOn: null,
      label:
        `Too early to call a trend — ${n} imports across ${spanDays} ` +
        `${spanDays === 1 ? 'day' : 'days'}${dateNote}. A projection needs ` +
        `${MIN_TREND_POINTS}+ imports on separate dates spanning ${MIN_TREND_SPAN_DAYS}+ days.`,
      projected: [],
    }
  }

  if (perDay >= 0) {
    return {
      ...window,
      verdict: 'not-shrinking',
      perDay,
      shrinking: false,
      clearsOn: null,
      label: 'Backlog is not shrinking — at the current pace it will not clear',
      projected: [],
    }
  }

  // Fitted value at the last observed date, walked down to zero. Using the
  // FITTED value (not the raw last point) keeps the dashed line continuous
  // with the regression rather than kinking at the final sample.
  const intercept = meanY - perDay * meanX
  const fittedLast = intercept + perDay * lastX
  const daysToZero = Math.max(1, Math.ceil(fittedLast / -perDay))
  const clearsOn = addDaysPHT(sorted[n - 1].date, daysToZero)

  const projected: number[] = []
  for (let i = 0; i < PROJECTION_STEPS; i++) {
    const t = i / (PROJECTION_STEPS - 1)
    // Anchor the first drawn point on the real last value so the dashed line
    // visually continues the solid one.
    const v = i === 0 ? lastActual : fittedLast * (1 - t)
    projected.push(Math.max(0, Math.round(v)))
  }
  projected[projected.length - 1] = 0

  return {
    ...window,
    verdict: 'clears',
    perDay,
    shrinking: true,
    clearsOn,
    label: `At the current pace, the expired backlog clears ~${monthYearLabel(clearsOn)}`,
    projected,
  }
}
