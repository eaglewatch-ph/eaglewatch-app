// Pure formatting helpers for durations. No React deps, no side effects.

/**
 * Format a total-minutes value as "Xh Ym" (e.g., "1h 23m", "12m", "2h").
 * - If minutes === 0, returns "0m".
 * - Omits the hours part when hours === 0 (e.g., "12m" not "0h 12m").
 * - Omits the minutes part when minutes === 0 (e.g., "2h" not "2h 0m").
 */
export function formatHM(totalMinutes: number): string {
  const m = Math.max(0, Math.round(totalMinutes))
  const h = Math.floor(m / 60)
  const mins = m % 60
  if (h === 0 && mins === 0) return '0m'
  if (h === 0) return `${mins}m`
  if (mins === 0) return `${h}h`
  return `${h}h ${mins}m`
}
