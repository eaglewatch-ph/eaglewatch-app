// Pure row mapping for the upsert helper in e2e/fixtures/seed-db.mjs (no I/O here, so
// scripts/__tests__/e2e-seed-created-at.test.ts covers it).
//
// A fresh CI database has created_at = insert time on every fixture row. The shared
// long-lived local stack keeps the first-insert time instead, so rows age out of
// "last 30 days" views. Stamping created_at on every upsert makes the local stack behave
// like CI.
//
// rows: the rows about to be upserted. Options:
//   hasCreatedAt   false -> the table has no created_at column; rows are returned as they are
//   stamp          ISO string taken once per upsert CALL (separate calls keep their CI-like order)
//   keepCreatedAt  true -> opt-out; rows are returned as they are
// A row that already carries created_at keeps it. Rows are copied, never mutated.
export function withFreshCreatedAt(rows, { hasCreatedAt, stamp, keepCreatedAt = false }) {
  if (!hasCreatedAt || keepCreatedAt) return rows
  return rows.map((r) => (r.created_at === undefined ? { ...r, created_at: stamp } : r))
}

// A strictly increasing ISO stamp per call: two calls within the same millisecond would
// otherwise tie and lose the CI insert order that specs may rely on (e.g. newest-first lists).
export function makeStampSource(now = () => Date.now()) {
  let last = 0
  return () => {
    last = Math.max(now(), last + 1)
    return new Date(last).toISOString()
  }
}

// PostgREST says `column <table>.created_at does not exist` (code 42703) when the table
// has no such column. Anything else is a real error the caller must surface.
export function isMissingCreatedAtColumn(error) {
  if (!error) return false
  const msg = String(error.message ?? '')
  return error.code === '42703' || (/created_at/.test(msg) && /does not exist/.test(msg))
}
