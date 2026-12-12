// lib/dashboard/freshness.ts
// Maps an as-of timestamp to a freshness bucket for dashboard cards.
//
// - fresh:    < 60 seconds old
// - stale:    1 - 5 minutes old
// - outdated: >= 5 minutes old (or future timestamp from clock skew)

export type Freshness = 'fresh' | 'stale' | 'outdated'

export function freshnessFor(asOfMs: number, nowMs: number): Freshness {
  const age = nowMs - asOfMs
  if (age < 0) return 'outdated'              // future timestamp = clock skew, treat as outdated
  if (age < 60_000) return 'fresh'             // under 1 minute
  if (age < 5 * 60_000) return 'stale'         // 1-5 minutes
  return 'outdated'                            // over 5 minutes
}
