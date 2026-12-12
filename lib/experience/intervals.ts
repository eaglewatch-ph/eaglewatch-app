// lib/experience/intervals.ts
// Pure day-math + interval merge (mirrors the v_guard_experience_days SQL).
// All dates are YYYY-MM-DD strings anchored to noon UTC for stable day counts
// (CLAUDE.md invariant #5).
import type { Interval } from './types'

const MS_PER_DAY = 86_400_000

function noonUtc(dateStr: string): number {
  return new Date(`${dateStr}T12:00:00Z`).getTime()
}

/** Calendar days from `a` to `b` (>= 0; negative spans clamp to 0). */
export function daysBetween(a: string, b: string): number {
  const d = Math.round((noonUtc(b) - noonUtc(a)) / MS_PER_DAY)
  return Math.max(0, d)
}

/** Merge overlapping/adjacent intervals into a minimal disjoint set (sorted by start). */
export function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length === 0) return []
  const sorted = [...intervals].sort((x, y) =>
    x.start < y.start ? -1 : x.start > y.start ? 1 : x.end < y.end ? -1 : 1,
  )
  const merged: Interval[] = [{ ...sorted[0] }]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]
    const last = merged[merged.length - 1]
    if (cur.start <= last.end) {
      // Overlap or touch — extend.
      if (cur.end > last.end) last.end = cur.end
    } else {
      merged.push({ ...cur })
    }
  }
  return merged
}

/** Total days covered by the merged intervals (no double-counting overlap). */
export function sumMergedDays(intervals: Interval[]): number {
  return mergeIntervals(intervals).reduce((sum, iv) => sum + daysBetween(iv.start, iv.end), 0)
}
