// lib/experience/trend-export.ts
// The Gained/Lost/Net monthly trend, flattened for export.
//
// ── THE DECISION: this exports the RAW series, not the clipped one. ──────────
// `clipTrendOutliers` exists purely so a linear y-axis survives a month that
// dwarfs the rest (the one-time 2026-05-27 backfill closed ~4.4k exits at once,
// −5,855 yrs). The value it substitutes is the AXIS CAP — a number chosen to
// make a chart readable, not a measurement of anything. The on-screen chart is
// explicit about this: it plots `clip.rows` but its tooltip reads `actual*`,
// i.e. it DRAWS clipped and REPORTS raw.
//
// A CSV has no axis to protect and no tooltip to correct itself with, so
// exporting the cap would write a fabricated figure into a spreadsheet with
// nothing left to signal that it isn't real — the same class of error as
// printing 0 for "no answer" that the rest of lib/experience guards against.
//
// So the rows carry the true figures, and `clippedOnChart` marks the months the
// chart drew at its edge. That is the bridge a reader needs when the download
// says −5,855 and the bar they exported it from looked like −112.
import { FLAT_YEARS } from './constants'
import { trendSeries } from './flow'
import { clipTrendOutliers } from './trend-clip'
import type { GainedRow, LostRow } from './types'

export type TrendCsvRow = {
  month: string
  gainedYears: number
  gainedCount: number
  /** Unsigned magnitude, like `TrendPoint.lost` — the chart negates it for
   *  display; the column header says "Lost", which carries the direction. */
  lostYears: number
  lostCount: number
  /** Unsigned magnitude. The SIGN lives in `netDirection`, deliberately:
   *  lib/csv.ts neutralizes any `-`-leading cell into text (`'-49.9`) via the
   *  shared OWASP predicate, which has NO numeric carve-out — a settled
   *  repo-wide decision (lib/__tests__/formula-injection.test.ts asserts it
   *  by name). A signed cell would therefore land in Sheets as text and break
   *  every SUM written over the column. Gained and Lost are both unsigned, so
   *  `= gained − lost` reconstructs the signed value from two live numbers. */
  netYears: number
  netDirection: 'gain' | 'loss' | 'flat'
  /** True when the on-screen chart drew this month at the axis edge rather
   *  than to scale. The figures in this row are the real ones either way. */
  clippedOnChart: boolean
}

function countByMonth<T>(rows: T[], month: (r: T) => string): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of rows) {
    const k = month(r).slice(0, 7)
    out.set(k, (out.get(k) ?? 0) + 1)
  }
  return out
}

/**
 * One row per trailing-12-month bucket. Head-counts ride alongside the years
 * because years alone can't be read: −56 yrs is a very different month if it
 * is two veterans rather than thirty first-weekers, and the chart has no room
 * to say which.
 */
export function trendExportRows(
  gained: GainedRow[], lost: LostRow[], today: string,
): TrendCsvRow[] {
  const rows = trendSeries(gained, lost, today)
  // Same call, same input as the page — so `clippedOnChart` can never claim a
  // month was clipped that the chart drew to scale, or miss one it didn't.
  const clippedMonths = new Set(clipTrendOutliers(rows).clipped.map(c => c.month))
  const gainedCounts = countByMonth(gained, r => r.hireDate)
  const lostCounts = countByMonth(lost, r => r.exitDate)
  return rows.map(r => ({
    month: r.month,
    gainedYears: r.gained,
    gainedCount: gainedCounts.get(r.month) ?? 0,
    lostYears: r.lost,
    lostCount: lostCounts.get(r.month) ?? 0,
    netYears: Math.abs(r.net),
    netDirection: Math.abs(r.net) < FLAT_YEARS ? 'flat' : r.net > 0 ? 'gain' : 'loss',
    clippedOnChart: clippedMonths.has(r.month),
  }))
}
