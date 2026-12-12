// Duplicate-movement detection. A guard movement is considered a duplicate
// when an existing row matches on (guard_id, movement_type, effective_date,
// detachment_id). New duplicates land as `review_status='needs_review'` with a
// `duplicate_of` pointer at the original — parked, nothing applied — so admins
// can resolve the conflict instead of two equivalent acknowledged rows surviving.
//
// A cancelled or withdrawn row is void, so it never counts either: a re-file after a
// cancel / withdraw applies normally. gm_file_movement (20261108120000, step 5) carries the
// SAME predicate in SQL (`review_status NOT IN ('cancelled', 'withdrawn')`);
// __tests__/duplicate-predicate-parity.test.ts pins the two lists equal. The client mirror
// (DuplicateMovementWarning.tsx) reads DUPLICATE_IGNORED_REVIEW_STATUSES too.
//
// System-filed AO/borrowed rows (the roster import's returns to duty, the stale-leave
// sweep's closers) are bookkeeping and never count: a real AO an admin files after the
// import's return is applied normally instead of being parked behind it.

import { excludeSystemFiledAos } from '@/lib/movements/system-filed'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any

/** The review statuses of a void movement: never "the existing record" a new filing collides with.
 *  Client-safe (this file imports only system-filed.ts); the SQL twin is in gm_file_movement step 5. */
export const DUPLICATE_IGNORED_REVIEW_STATUSES = ['cancelled', 'withdrawn'] as const

/** PostgREST `not.in` list literal for DUPLICATE_IGNORED_REVIEW_STATUSES: `(cancelled,withdrawn)`. */
export const DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER = `(${DUPLICATE_IGNORED_REVIEW_STATUSES.join(',')})`

export const DUP_AUTOFLAG_NOTES =
  'Auto-detected duplicate guard movement (same guard, type, effective date, and detachment) — parked in Needs Review. Admin to resolve.'

/**
 * Returns the canonical (oldest, non-duplicate, not cancelled / withdrawn) row id
 * matching the given tuple, or null if no duplicate exists. Returns null if any of the four key
 * fields are missing — duplicates are only meaningful when all four match.
 *
 * `olderThan` (the review funnel's park decision, no row yet = the pre-filing warning leaves it out): only a twin filed BEFORE that row
 * counts, by (created_at, id) — the order gm_review_movement parks by. The comparison runs in the database (Postgres timestamps carry
 * microseconds a JS Date would round), so a row outside the canonical set never gets a newer twin as its "original" (a park the database refuses).
 */
export async function findDuplicateMovement(
  supabase: AnySupabase,
  guardId: string | null | undefined,
  movementType: string | null | undefined,
  effectiveDate: string | null | undefined,
  detachmentId: string | null | undefined,
  olderThan?: { createdAt: string; id: string },
): Promise<string | null> {
  if (!guardId || !movementType || !effectiveDate || !detachmentId) return null
  let query = supabase
    .from('guard_movement_reports')
    .select('id')
    .eq('guard_id', guardId)
    .eq('movement_type', movementType)
    .eq('effective_date', effectiveDate)
    .eq('detachment_id', detachmentId)
    .is('duplicate_of', null) // point at the canonical, never at another duplicate
    .not('review_status', 'in', DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER) // a void (cancelled / withdrawn) row is no one's original
  if (olderThan) {
    // created_at < X OR (created_at = X AND id < Y); values double-quoted so the timestamp's `:` and `+` survive the filter grammar. A second .or() ANDs with the system-filed one.
    const x = olderThan.createdAt.replace(/"/g, '')
    const y = olderThan.id.replace(/"/g, '')
    query = query.or(`created_at.lt."${x}",and(created_at.eq."${x}",id.lt."${y}")`)
  }
  const { data } = await excludeSystemFiledAos(query)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true }) // the database's oldest-first tiebreak (gm_review_movement): same-transaction inserts share created_at
    .limit(1)
    .maybeSingle()
  return (data as { id: string } | null)?.id ?? null
}
