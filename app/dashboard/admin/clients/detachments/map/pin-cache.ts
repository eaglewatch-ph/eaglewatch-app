// Module-level pin cache for DetachmentMapView. QueuePageShell unmounts the map
// whenever the user toggles Map → Table (config.mapView renders only while
// viewMode === 'map'), so component state alone can't make the toggle back
// instant. Keyed by the serialized filter (the raw URL params): a hit within
// TTL renders with NO refetch at all; an expired hit still paints instantly
// (stale) while a background refetch replaces it. "Refresh coverage" clears the
// whole cache — its entire point is fresher data.
//
// Pin sync: entries filtered by My Sites (?my_sites=1) are resolved server-side
// from the user's pinned ids (map-actions.ts), so a pin change makes them wrong.
// While the view is mounted, onPinsChanged → invalidateMySitesEntries(). While
// it is UNMOUNTED nobody hears the event, so every read first checks the global
// pins version (lib/dashboard/pins-event.ts) against the one the cache was last
// reconciled at.
//
// Epoch: every invalidation bumps `epoch`. A fetch captures the epoch when it
// STARTS and may only write its result if the epoch is unchanged, so an older
// in-flight request (started before the pin change / cache clear) cannot
// repopulate the cache with data it read before the change.

import { getPinsVersion } from '@/lib/dashboard/pins-event'
import { parseDetachmentFilterFromParams } from '@/lib/detachments/filter'
import type { MapPinResult } from './map-actions'

export const CACHE_TTL_MS = 2 * 60 * 1000

export interface PinCacheEntry { result: MapPinResult; at: number }

const entries = new Map<string, PinCacheEntry>()
let epoch = 0
let reconciledPinsVersion = getPinsVersion()

/** Does the cached result for this key depend on the user's pinned sites? */
export function dependsOnMySites(key: string): boolean {
  try {
    const params = JSON.parse(key) as Record<string, string | string[] | undefined> | null
    if (!params || typeof params !== 'object') return false
    return parseDetachmentFilterFromParams(params).mySites === true
  } catch {
    return false
  }
}

/** Drop every entry that depends on My Sites; bumps the epoch. */
export function invalidateMySitesEntries(): void {
  for (const key of [...entries.keys()]) {
    if (dependsOnMySites(key)) entries.delete(key)
  }
  reconciledPinsVersion = getPinsVersion()
  epoch += 1
}

/** Drop everything (Refresh coverage, geocode); bumps the epoch. */
export function clearPinCache(): void {
  entries.clear()
  reconciledPinsVersion = getPinsVersion()
  epoch += 1
}

/** Reconcile with pin changes that happened while nothing was listening. */
function syncWithPinsVersion(): void {
  if (getPinsVersion() !== reconciledPinsVersion) invalidateMySitesEntries()
}

export function getPinCache(key: string): PinCacheEntry | undefined {
  syncWithPinsVersion()
  return entries.get(key)
}

/** Epoch to capture when a fetch starts (pass it back to setPinCache). */
export function pinCacheEpoch(): number {
  syncWithPinsVersion()
  return epoch
}

/** Write a result unless the cache was invalidated since the fetch started. */
export function setPinCache(key: string, result: MapPinResult, startedAtEpoch: number): boolean {
  if (startedAtEpoch !== epoch) return false
  entries.set(key, { result, at: Date.now() })
  return true
}
