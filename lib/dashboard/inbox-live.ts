// lib/dashboard/inbox-live.ts
//
// Realtime boundary of the Action Inbox card. The list and the bell are filtered in the database (v_notification_center); a raw realtime INSERT is not.
export type LiveDecision = 'show' | 'hide' | 'verify'

/** hiddenKinds === null means the admin's switches could not be read: never decide blindly ('verify'). */
export function liveInboxRowDecision(row: { type: string }, hiddenKinds: readonly string[] | null): LiveDecision {
  if (hiddenKinds === null) return 'verify'
  return hiddenKinds.includes(row.type) ? 'hide' : 'show'
}

/** Admit the live row only if the DB-filtered list (getInboxItems) contains it. A failed refetch (null: getInboxItems could not read the list) or a rejected one admits nothing: the row shows on the next load. */
export async function verifyLiveInboxRow(rowId: string, fetchFiltered: () => Promise<readonly { id: string }[] | null>): Promise<boolean> {
  try { return ((await fetchFiltered()) ?? []).some((i) => i.id === rowId) } catch { return false }
}

/** Per-row event generations. Every event about a row takes a fresh number from ONE monotonic counter (never reset, so a stale number can never
 *  collide with a later one); an asynchronous verification remembers the number it started with and may only act while it is still the row's
 *  latest. This is how a slow refetch is kept from undoing a newer realtime UPDATE (another admin's acknowledgement) for the same row. */
export function createRowGenerations(): { bump(id: string): number; isCurrent(id: string, gen: number): boolean } {
  let counter = 0
  const latest = new Map<string, number>()
  return {
    bump(id) { counter += 1; latest.set(id, counter); return counter },
    isCurrent(id, gen) { return latest.get(id) === gen },
  }
}
