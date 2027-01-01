// Picks the detachment a fresh guard sound-off should default to.
//
// Guards frequently cover a store other than their home assignment
// (`employees.detachment_id`) for weeks at a time without the record being
// updated — 109 active guards were in this state as of 2026-07. Defaulting the
// picker to their stale home meant sound-offs silently landed at the wrong
// store, invisible to whoever monitors where they actually work (reported
// by a guard with 85 recent sound-offs at the store actually covered vs 6 at
// the home store; that day's start filed at the home default and never showed
// up in the other store's monitoring until it was deleted and re-filed).
//
// So prefer the guard's MOST-RECENTLY-USED active detachment (where they last
// actually filed) and fall back to home only when there's no usable recent
// post. A terminated/inactive home is never pre-selected — the picker hides it.
//
// Pure so it can be unit-tested and shared; the page supplies the data.
export function pickSoundoffDefaultDetachment(input: {
  /** Recent sound-off detachment ids, MOST RECENT FIRST (may hold nulls/dupes/terminated). */
  recentDetachmentIds: (string | null | undefined)[]
  /** Ids the picker actually lists (active, non-terminated detachments). */
  activeDetachmentIds: Iterable<string>
  /** Guard's home assignment (`employees.detachment_id`), or null. */
  homeDetachmentId: string | null
}): string | null {
  const active =
    input.activeDetachmentIds instanceof Set
      ? input.activeDetachmentIds
      : new Set(input.activeDetachmentIds)

  // Most-recently-used post that is still an active, pickable detachment.
  for (const id of input.recentDetachmentIds) {
    if (id && active.has(id)) return id
  }

  // Fall back to home, but only if it's active (a terminated home is hidden
  // from the picker and must not be pre-selected).
  if (input.homeDetachmentId && active.has(input.homeDetachmentId)) {
    return input.homeDetachmentId
  }
  return null
}

/**
 * The guard's "usual" post — the most-frequently-used active detachment across
 * their recent sound-offs. Used to nudge the guard when they PICK a store that
 * differs from where they normally file ("You usually file at X — filing at Y
 * today?"). Distinct from the default (most-recent): "usual" is a stable
 * frequency signal, so a one-off cover doesn't become the thing we nudge
 * against. Returns null unless a store clears `minCount` (avoids nudging on a
 * thin history where no clear pattern exists). Ties break toward the more
 * recent store (recentDetachmentIds is most-recent-first).
 */
export function pickUsualDetachment(
  recentDetachmentIds: (string | null | undefined)[],
  activeDetachmentIds: Iterable<string>,
  minCount = 3,
): string | null {
  const active =
    activeDetachmentIds instanceof Set ? activeDetachmentIds : new Set(activeDetachmentIds)
  const counts = new Map<string, number>()
  let bestId: string | null = null
  let bestCount = 0
  for (const id of recentDetachmentIds) {
    if (!id || !active.has(id)) continue
    const c = (counts.get(id) ?? 0) + 1
    counts.set(id, c)
    // Strictly-greater keeps the earlier (more-recent) store on ties.
    if (c > bestCount) {
      bestCount = c
      bestId = id
    }
  }
  return bestCount >= minCount ? bestId : null
}

/**
 * Orders the sound-off store picker by RELEVANCE instead of alphabetically.
 *
 * Alphabetical order made the top of the list a trap: "Abercrombie & Fitch -
 * Mall of Asia" sorts ahead of every other active detachment, so a mis-tap on
 * the first row filed there — and because the default is the most-recently-used
 * store, that one slip became the pre-selected default for every sound-off
 * afterwards. A&F accumulated rows from 15 different guards this way; only 3
 * were actually posted there.
 *
 * Order: stores the guard recently filed at (most recent first) → their home
 * assignment → everyone else alphabetically. A guard's real post is now
 * essentially always the first row, and the alphabetical head of the roster is
 * no longer a store nobody meant to pick.
 *
 * Pure and stable — ties keep the caller's incoming order, which is already
 * alphabetical from the query. Does not filter: every store stays reachable
 * through the picker's search box.
 */
export function sortDetachmentsByRelevance<T extends { id: string }>(
  detachments: readonly T[],
  input: {
    /** Recent sound-off detachment ids, MOST RECENT FIRST (may hold nulls/dupes). */
    recentDetachmentIds: (string | null | undefined)[]
    /** Guard's home assignment (`employees.detachment_id`), or null. */
    homeDetachmentId?: string | null
  },
): T[] {
  // First occurrence wins — recentDetachmentIds is most-recent-first, so the
  // lowest index is the most recently used store.
  const recency = new Map<string, number>()
  for (const id of input.recentDetachmentIds) {
    if (id && !recency.has(id)) recency.set(id, recency.size)
  }

  // Lower rank sorts first. Recent stores occupy 0..n-1 in recency order; home
  // takes the slot right after them; everything else shares the last bucket and
  // keeps its incoming (alphabetical) order.
  const RECENT_BASE = 0
  const homeRank = recency.size
  const restRank = recency.size + 1
  const rankOf = (id: string): number => {
    const r = recency.get(id)
    if (r !== undefined) return RECENT_BASE + r
    if (input.homeDetachmentId && id === input.homeDetachmentId) return homeRank
    return restRank
  }

  // Decorate-sort-undecorate: Array.prototype.sort is spec-stable, but pairing
  // the rank with the original index makes the tie-break explicit rather than
  // relying on that guarantee.
  return detachments
    .map((d, i) => ({ d, rank: rankOf(d.id), i }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.d)
}

/**
 * The subset of `recentDetachmentIds` that are still pickable, in recency
 * order. The picker uses this to badge those rows "Recent" and rule a divider
 * under the last one, so the reordering above is visible rather than looking
 * like an arbitrary shuffle of an alphabetical list.
 */
export function recentPickableIds(
  recentDetachmentIds: (string | null | undefined)[],
  activeDetachmentIds: Iterable<string>,
  limit = 5,
): string[] {
  const active =
    activeDetachmentIds instanceof Set ? activeDetachmentIds : new Set(activeDetachmentIds)
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of recentDetachmentIds) {
    if (!id || seen.has(id) || !active.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= limit) break
  }
  return out
}
