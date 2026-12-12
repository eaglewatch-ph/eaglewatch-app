// PURE checks for the "Not a duplicate" action. The server re-runs the matcher
// on live rows so a tampered or stale request can't dismiss a pair the card
// would not show.
import { findSimilarDetachments, type DetachmentNameCandidate } from '@/lib/detachments/similar-names'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

export function orderPair(x: string, y: string): [string, string] {
  return x < y ? [x, y] : [y, x]
}

export function validateDismissal(
  a: DetachmentNameCandidate | null,
  b: DetachmentNameCandidate | null,
): { ok: true; reason: string } | { ok: false; error: string } {
  if (!a || !b) return { ok: false, error: 'Store not found.' }
  if (a.id === b.id) return { ok: false, error: 'Pick two different stores.' }
  if (!a.client_id || a.client_id !== b.client_id) return { ok: false, error: 'These stores belong to different clients.' }
  if (!ACTIVE.has(a.status) || !ACTIVE.has(b.status)) return { ok: false, error: 'Both stores must be active.' }
  const match = findSimilarDetachments([b], {
    name: a.name, clientId: a.client_id, excludeId: a.id, latitude: a.latitude, longitude: a.longitude,
  })[0]
  if (!match) return { ok: false, error: 'This pair is no longer flagged. Refresh the page.' }
  return { ok: true, reason: match.reason }
}

/** The names the admin saw, keyed to the ids as the client sent them (a -> aId, b -> bId). */
export type ExpectedNames = { a: string; b: string }

/**
 * Expected names re-ordered to match orderPair(aId, bId) (ids compared lower-case), so each
 * name stays with the id it was displayed for even when the ids arrive swapped. null when
 * the shape is wrong: not an object, or a name that is not a non-empty string. No length cap:
 * detachments.name is unbounded text, and the comparison is exact.
 */
export function orderedExpectedNames(aId: string, bId: string, names: unknown): [string, string] | null {
  if (!names || typeof names !== 'object') return null
  const { a, b } = names as Record<string, unknown>
  const ok = (v: unknown): v is string => typeof v === 'string' && v.length > 0
  if (!ok(a) || !ok(b)) return null
  // Same rule as orderPair: [x, y] when x < y, otherwise swapped.
  return aId.toLowerCase() < bId.toLowerCase() ? [a, b] : [b, a]
}
