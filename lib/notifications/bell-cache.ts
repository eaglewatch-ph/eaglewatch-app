// A very short-lived, per-user, per-process cache for the layout bell's data.
//
// Why this exists: AdminNotificationBellLoader lives in the ROOT dashboard
// layout, so it runs on every admin page render — including every
// router.refresh() and every revalidatePath() from a server action, in every
// open tab. That was ~4,000 calls to notification_center_counts() plus a
// recent-20 read and its enrichment. The RPC itself is fast (7.6ms warm, 100%
// buffer hits); the cost is the number of times it runs, so the fix is call
// volume, not the SQL. There is no index to add — the admin branch of
// v_notification_center has no WHERE clause by design (the admin inbox is
// team-shared).
//
// Correctness: this is a badge, not an authorization decision, and it is only
// the SEED value — once the bell hydrates it keeps itself current over realtime
// and refreshBellData(), which bypasses this cache and re-primes it. A user's
// own read/unread actions invalidate their entry, so the one case that would be
// noticeable ("I cleared the badge, reloaded, and it came back") cannot happen.
// The residual staleness is a count that another admin changed less than TTL_MS
// ago, on a hard reload, with realtime not yet delivered.
//
// Deliberately per-process (a serverless instance keeps its own copy) rather
// than unstable_cache: the read needs the caller's cookie-bound Supabase client
// so RLS scopes it to them, and dynamic APIs like cookies() are not usable
// inside an unstable_cache callback.
import type { BellData } from './bell-data'

const TTL_MS = 15_000
/** Bounds memory on a long-lived instance; admins per process is small. */
const MAX_ENTRIES = 200

type Entry = {
  /** Resolved data, once the load has settled. */
  data?: BellData
  /** In-flight load — shared so a burst of concurrent renders issues one query. */
  inFlight?: Promise<BellData>
  expiresAt: number
}

const entries = new Map<string, Entry>()

function prune(now: number): void {
  for (const [key, e] of entries) {
    if (e.expiresAt <= now && !e.inFlight) entries.delete(key)
  }
  // Map preserves insertion order, so the front is the oldest.
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next()
    if (oldest.done) break
    entries.delete(oldest.value)
  }
}

/**
 * Return this user's bell data, reusing a recent read when there is one and
 * collapsing concurrent misses into a single query.
 */
export async function getCachedBellData(
  userId: string,
  load: () => Promise<BellData>,
): Promise<BellData> {
  const now = Date.now()
  const hit = entries.get(userId)
  if (hit) {
    if (hit.inFlight) return hit.inFlight
    if (hit.data && hit.expiresAt > now) return hit.data
  }

  const inFlight = load()
  entries.set(userId, { inFlight, expiresAt: now + TTL_MS })
  try {
    const data = await inFlight
    entries.set(userId, { data, expiresAt: Date.now() + TTL_MS })
    prune(Date.now())
    return data
  } catch (e) {
    // Never cache a failure — the next render should try again.
    entries.delete(userId)
    throw e
  }
}

/** Store a freshly-read value (used by the bell's own targeted refresh). */
export function primeBellCache(userId: string, data: BellData): void {
  entries.set(userId, { data, expiresAt: Date.now() + TTL_MS })
  prune(Date.now())
}

/** Drop this user's entry — call after anything that changes what they have
 *  read, so their next page render reflects it immediately. */
export function invalidateBellCache(userId: string): void {
  entries.delete(userId)
}
