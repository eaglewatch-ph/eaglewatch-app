/**
 * Pure state for the admin "new items — tap to refresh" pill.
 *
 * `baseline` is the row count we treat as "already seen" — `null` until the
 * first successful poll seeds it. `newCount` is what the pill surfaces.
 */
export interface SignalState {
  baseline: number | null
  newCount: number
}

export const INITIAL_SIGNAL: SignalState = { baseline: null, newCount: 0 }

/**
 * Fold a freshly-polled count into the signal state.
 * - `current == null` (query failed) → unchanged; never alarm on a blip.
 * - baseline unset → seed it silently, no banner.
 * - `current > baseline` → surface the delta, KEEP the original baseline so the
 *   delta keeps growing as more rows arrive between taps.
 * - `current < baseline` → rows were removed; lower the baseline to the new
 *   floor so a later increase measures correctly. No banner.
 * - equal → no change.
 */
export function foldSignal(state: SignalState, current: number | null): SignalState {
  if (current == null) return state
  if (state.baseline == null) return { baseline: current, newCount: 0 }
  if (current > state.baseline) return { baseline: state.baseline, newCount: current - state.baseline }
  if (current < state.baseline) return { baseline: current, newCount: 0 }
  return { baseline: state.baseline, newCount: 0 }
}

/** After the user taps refresh: treat the latest known total as seen. */
export function resetSignal(state: SignalState): SignalState {
  const seen = (state.baseline ?? 0) + state.newCount
  return { baseline: seen, newCount: 0 }
}
