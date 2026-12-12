// Pure compliance math for the metric strip + sparkline. No server deps.

/** Whole-percent up-to-date rate. 0 (not NaN) when no active users. */
export function complianceRate(x: { activeCount: number; overdueCount: number }): number {
  if (x.activeCount <= 0) return 0
  return Math.round(((x.activeCount - x.overdueCount) / x.activeCount) * 100)
}

export type CyclePoint = { cycleEndMs: number; submitted: number; rate: number | null }

/** One trend point from an already-counted cycle (the loader counts per window in the database).
 *  Clamp at 100: `submitted` counts report rows and a guard can resubmit
 *  within a cycle, so the raw ratio can exceed 1 — >100% reads as a bug. */
export function cyclePoint(cycleEndMs: number, submitted: number, headcount: number): CyclePoint {
  return { cycleEndMs, submitted, rate: headcount > 0 ? Math.min(100, Math.round((submitted / headcount) * 100)) : null }
}
