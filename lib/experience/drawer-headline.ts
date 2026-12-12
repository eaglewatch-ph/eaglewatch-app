// lib/experience/drawer-headline.ts
// Headline source selection for the Command Drawer's Crew experience section.
//
// The contract (spec 2026-08-25-guard-experience-design.md): exactly ONE
// source feeds the headline per render, never a silent mix.
//   * Primary: the stock series' newest plotted point — but only when that
//     point IS the current month. seriesEndpoints.last silently falls back to
//     an earlier month when the current month's point is null (site emptied,
//     or all-unknown starts), and a July total presented as current beside a
//     today-sourced band strip is exactly the divergence this section was
//     re-sourced to eliminate.
//   * Fallback: today's snapshot (sum days / count non-unk over this site's
//     members) — used when the series failed OR went stale.
// Pure and dependency-light so the drawer's one piece of real logic is
// testable without the RPCs.
import { daysToYears } from './experience'
import type { StockSeriesRow } from './stock-series'

export type SnapshotSummary = {
  /** Sum of ew days over members with a usable start (unk rows contribute 0). */
  totalDays: number
  counted: number
  unknown: number
}

export type CrewHeadline = {
  /** Null when counted === 0 — a total over nobody is undefined, not 0. */
  totalYears: number | null
  counted: number
  unknown: number
  avgYears: number | null
  /** Which source produced the figures — 'series' is the primary path. */
  source: 'series' | 'snapshot'
}

export function crewHeadline(args: {
  /** seriesEndpoints(spark.totalYears).last — may be a STALE month. */
  seriesLast: { month: string; value: number } | null
  /** The RPC row for seriesLast.month (carries counted/unknown). */
  latestRow: StockSeriesRow | undefined
  /** today.slice(0, 7) */
  currentMonth: string
  /** Today's snapshot summarized over this site's members; null = RPC failed. */
  snapshot: SnapshotSummary | null
}): CrewHeadline | null {
  const { seriesLast, latestRow, currentMonth, snapshot } = args

  if (seriesLast && seriesLast.month === currentMonth && latestRow) {
    return {
      totalYears: seriesLast.value,
      counted: latestRow.counted,
      unknown: latestRow.unknown,
      // Derived from totalYears/counted (NOT latestRow.avg_days) so the two
      // printed figures can never round to disagree with each other.
      avgYears: latestRow.counted > 0 ? seriesLast.value / latestRow.counted : null,
      source: 'series',
    }
  }

  if (snapshot) {
    const totalYears = snapshot.counted > 0 ? daysToYears(snapshot.totalDays) : null
    return {
      totalYears,
      counted: snapshot.counted,
      unknown: snapshot.unknown,
      avgYears: totalYears != null ? totalYears / snapshot.counted : null,
      source: 'snapshot',
    }
  }

  return null
}
