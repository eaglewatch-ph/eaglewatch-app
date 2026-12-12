// lib/dashboard/activity/drawer-helpers.ts
// Pure decision helpers for the Recent Activity drawer. No imports —
// client-safe and unit-testable.

/** Refetch on open when the cached page is older than this. */
export const DRAWER_STALE_MS = 120_000

export function shouldRefetchOnOpen(
  lastFetchedMs: number | null,
  nowMs: number,
  newCount: number,
): boolean {
  if (lastFetchedMs === null) return true
  if (newCount > 0) return true
  return nowMs - lastFetchedMs > DRAWER_STALE_MS
}

export function isNewSince(occurredAtIso: string, lastSeenIso: string | null): boolean {
  if (!lastSeenIso) return false
  const occurred = Date.parse(occurredAtIso)
  const seen = Date.parse(lastSeenIso)
  if (Number.isNaN(occurred) || Number.isNaN(seen)) return false
  return occurred > seen
}
