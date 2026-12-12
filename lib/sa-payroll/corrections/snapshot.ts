// lib/sa-payroll/corrections/snapshot.ts
//
// Pure (no server imports): the image of the target sound-off the SA saw when they asked, and the test "is it still the same?".
// Shared by the Approve action (apply-stored.ts re-exports both) and the Corrections page's card state (history.ts), so the card and the
// action agree. Kept apart from apply-stored.ts so a reader of the pure test does not pull the service-role / RPC module in with it.
import type { soundoffImageMs } from './rules'

/** The six keys of a target snapshot (soundoffImageMs). */
export const SNAPSHOT_KEYS = ['id', 'submitted_at', 'type', 'status', 'shift', 'deleted'] as const

/** Pure: does the stored image equal the live one on all six keys? A non-object, an array or a missing key is a mismatch. */
export function snapshotMatches(stored: unknown, live: ReturnType<typeof soundoffImageMs>): boolean {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return false
  const s = stored as Record<string, unknown>
  return SNAPSHOT_KEYS.every((k) => k in s && s[k] === live[k])
}
