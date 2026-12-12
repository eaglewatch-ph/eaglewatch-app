/**
 * The one UUID shape check for app code. Postgres accepts any hex 8-4-4-4-12
 * (case-insensitive, no version/variant constraint, nil UUID included), so this
 * does too: use it to reject a malformed id before it reaches a query, where it
 * would otherwise make the whole PostgREST request error out.
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

/** For log fields: never logs a caller string that is not a uuid (a typed note or path would otherwise reach the log). */
export function logId(value: unknown): string {
  return isUuid(value) ? value : 'invalid-id'
}

// RFC 4122 v4 uuid for the per-file idempotency key (the server requires a uuid). crypto.randomUUID
// is secure-context only, so fall back to getRandomValues, which is not.
export function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
