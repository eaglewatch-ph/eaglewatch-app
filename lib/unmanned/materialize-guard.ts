// In-memory skip-if-recent guard for the unmanned materialize step.
//
// NOTE: per-process (per serverless instance) — best-effort. It only ever
// SKIPS work that was just done for the identical (scope, period) key, so it
// can never surface stale/incorrect data; worst case it doesn't skip and we
// materialize as before.

const TTL_MS = 60_000

const lastMaterializedAt = new Map<string, number>()

export function isRecentlyMaterialized(key: string): boolean {
  const t = lastMaterializedAt.get(key)
  if (t === undefined) return false
  return Date.now() - t < TTL_MS
}

export function markMaterialized(key: string): void {
  lastMaterializedAt.set(key, Date.now())
}

/** Test-only: reset all in-memory state. */
export function __resetMaterializeGuard(): void {
  lastMaterializedAt.clear()
}
