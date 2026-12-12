// lib/offline/seed-fetch.ts
// Client-side readers for the two server values the offline picker cache needs.
// Plain fetches of GET route handlers, never Server Actions: the seeder runs on
// mount, and an action dispatched while the page still streams makes React
// client-render every not-yet-revealed Suspense boundary
// (app/api/training/enrollment-sync/route.ts has the full story).
//
// Same contract the actions had: a non-OK answer or a network failure REJECTS,
// and refreshPickerCache's catch keeps the prior cache.
import type { CachedIdentity } from './identity'

export const OFFLINE_IDENTITY_URL = '/api/offline/identity'
export const PICKER_SEED_SCOPE_URL = '/api/offline/picker-seed-scope'

export type PickerSeedScope = { accessibleDetachmentIds: string[]; canSeedEmployees: boolean }

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  // A caller's signal (the ordered seed's timeout or a newer request) cancels the request itself.
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...(signal ? { signal } : {}) })
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return (await res.json()) as T
}

export const fetchOfflineIdentity = (signal?: AbortSignal) => getJson<CachedIdentity | null>(OFFLINE_IDENTITY_URL, signal)
export const fetchPickerSeedScope = (signal?: AbortSignal) => getJson<PickerSeedScope>(PICKER_SEED_SCOPE_URL, signal)
