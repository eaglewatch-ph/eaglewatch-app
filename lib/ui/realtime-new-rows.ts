// lib/ui/realtime-new-rows.ts
/**
 * Pure state for the realtime variant of the admin "new items — tap to
 * refresh" pill (Sprint 10 PR8b). Counts DISTINCT rows that have arrived
 * (and matched a predicate) since the page loaded / last refresh. Dedupe is
 * by row id so an UPDATE'd-twice row counts once — important for the
 * Out-Guards tracker, where a row can change review_status more than once.
 */
export interface RealtimeSeen {
  /** Ids counted since the last reset, in arrival order. */
  ids: string[]
  newCount: number
}

export const INITIAL_REALTIME_SEEN: RealtimeSeen = { ids: [], newCount: 0 }

/**
 * Fold one realtime payload into the seen-state.
 * - `matches` false (predicate rejected the row) → unchanged, not counted.
 * - missing id → unchanged (defensive; payloads always carry a PK).
 * - already-seen id → unchanged, not counted (dedupe).
 * - otherwise → append the id, bump newCount, report `counted: true` so the
 *   caller can fire a per-new-row side effect (e.g. the main-queue toast).
 */
export function foldRealtimeRow(
  state: RealtimeSeen,
  id: string | null | undefined,
  matches: boolean,
): { state: RealtimeSeen; counted: boolean } {
  if (!matches || !id || state.ids.includes(id)) return { state, counted: false }
  const ids = [...state.ids, id]
  return { state: { ids, newCount: ids.length }, counted: true }
}

/** After the user taps refresh: forget everything seen so far. */
export function resetRealtimeSeen(_state: RealtimeSeen): RealtimeSeen {
  return INITIAL_REALTIME_SEEN
}
