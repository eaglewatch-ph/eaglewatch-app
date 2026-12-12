import type { CompletenessInfo } from './types'

// A file that parses to fewer than this fraction of current active stores is
// treated as partial → closures paused (one bad upload can't mass-close stores).
export const COMPLETENESS_MIN_RATIO = 0.6
// Even on a complete file, closing more than this many stores needs an explicit
// "yes, close these N" confirm. Smaller of 10% of active or 15 rows.
export function closeConfirmThreshold(currentActive: number): number {
  return Math.min(Math.floor(currentActive * 0.1), 15)
}

export function evaluateCompleteness(input: {
  parsedPresent: number
  currentActive: number
  closedCount: number
}): CompletenessInfo {
  const { parsedPresent, currentActive, closedCount } = input
  // `> 1` (not `> 0`): the ratio guard is meaningless with only 1 active store
  // (0 < 0.6×1 would always pause → the one store can never be closed). The
  // degenerate 1-store case must still allow closure, so skip the ratio check.
  const closuresPaused =
    currentActive > 1 && parsedPresent < COMPLETENESS_MIN_RATIO * currentActive
  const closeConfirmRequired =
    !closuresPaused && closedCount > closeConfirmThreshold(currentActive)
  return { parsedPresent, currentActive, closuresPaused, closeConfirmRequired }
}
