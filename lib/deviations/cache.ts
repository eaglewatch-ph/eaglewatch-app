// Minimal module-level LRU cache for non-compliance dashboard results.
//
// Lifetime: lives in Node memory for the duration of the dev / serverless
// worker process. Useful for warm requests; cold-starts re-prime. Each
// distinct (clientKind, scopeHash, periodStart, periodEnd) gets its own
// entry; TTL bounds staleness, MAX_ENTRIES bounds memory.

import { createHash } from 'node:crypto'

const TTL_MS = 30_000
const MAX_ENTRIES = 64
/** The "All" chip's start date barely moves, so it lives much longer than a view — in its OWN map (Fable F8). */
const EARLIEST_TTL_MS = 10 * 60_000
const EARLIEST_MAX_ENTRIES = 32

type Entry<T> = { value: T; expiresAt: number }

function createTtlCache(ttlMs: number, maxEntries: number) {
  const store = new Map<string, Entry<unknown>>()
  return {
    get<T>(key: string): T | null {
      const hit = store.get(key) as Entry<T> | undefined
      if (!hit) return null
      if (Date.now() > hit.expiresAt) {
        store.delete(key)
        return null
      }
      // Move to end so it's most-recently-used (re-insert).
      store.delete(key)
      store.set(key, hit)
      return hit.value
    },
    set<T>(key: string, value: T): void {
      store.set(key, { value, expiresAt: Date.now() + ttlMs })
      if (store.size <= maxEntries) return
      // Evict oldest insertion (Map preserves insertion order).
      const first = store.keys().next().value
      if (first !== undefined) store.delete(first)
    },
  }
}

const viewStore = createTtlCache(TTL_MS, MAX_ENTRIES)
const earliestStore = createTtlCache(EARLIEST_TTL_MS, EARLIEST_MAX_ENTRIES)

export const cacheGet = <T>(key: string): T | null => viewStore.get<T>(key)
export const cacheSet = <T>(key: string, value: T): void => viewStore.set(key, value)
export const earliestCacheGet = <T>(key: string): T | null => earliestStore.get<T>(key)
export const earliestCacheSet = <T>(key: string, value: T): void => earliestStore.set(key, value)

/**
 * Build a stable cache key for a non-compliance dashboard load. Scope IDs are
 * sorted so different orderings hit the same entry.
 */
export function noncomplianceCacheKey(
  clientKind: string,
  scopeDetachmentIds: string[],
  periodStart: string,
  periodEnd: string,
): string {
  const sorted = [...scopeDetachmentIds].sort().join(',')
  return `nc:${clientKind}:${periodStart}:${periodEnd}:${sorted}`
}

/**
 * Cache key for the `non_compliance_view` result. The VIEWER is part of the key: RLS gives two logins of the same scope
 * different action visibility and (for linked logins) different row visibility, so one login must never be served rows
 * another one warmed. Callers read the cache only AFTER they authorized the viewer. `scopeKey` is the caller's own stable
 * serialization of every remaining argument (ids sorted); it is hashed to keep a 223-store scope from making 8 KB keys.
 */
export function noncomplianceViewCacheKey(viewerId: string, scopeKey: string): string {
  return `ncv:${viewerId}:${createHash('sha1').update(scopeKey).digest('hex')}`
}

/** Cache key for the "All" chip's earliest date (viewer-keyed like the view; its own map). */
export function noncomplianceEarliestCacheKey(viewerId: string, clientKind: string, detachmentIds: string[]): string {
  const sorted = [...detachmentIds].sort().join(',')
  return `nce:${viewerId}:${clientKind}:${createHash('sha1').update(sorted).digest('hex')}`
}
