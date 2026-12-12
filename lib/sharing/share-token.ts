// Pure, client-safe share-token helpers. The token MINT (node:crypto) lives in
// the server-only `mint-share-token.ts` so this module can be imported by the
// client share dialog (for the TTL constants) without pulling node:crypto into
// the browser bundle (Turbopack rejects that scheme).

/** Shown when the "is there already a live link?" lookup fails — never treated as "no link". */
export const ACTIVE_LOOKUP_FAILED = 'Could not check for an existing link — try again.'

/** Default validity for a new public UIR share link (owner decision). */
export const DEFAULT_SHARE_TTL_DAYS = 7

/** Allowed custom expiry choices surfaced in the admin dialog. */
export const SHARE_TTL_CHOICES = [7, 30, 90] as const

/** ISO expiry = now + `days` (default 7). */
export function shareTokenExpiry(now: Date, days: number = DEFAULT_SHARE_TTL_DAYS): string {
  return new Date(now.getTime() + days * 24 * 3600 * 1000).toISOString()
}

/** Pure usability check — false if revoked or past expiry. */
export function isShareTokenUsable(
  row: { expires_at: string; revoked_at: string | null },
  now: Date,
): boolean {
  if (row.revoked_at) return false
  return new Date(row.expires_at) > now
}

/** Lifecycle classification for an audit/status view. Revoked takes
 *  precedence over expiry. Mirrors `isShareTokenUsable` (active ⇔ usable). */
export function shareTokenStatus(
  row: { expires_at: string; revoked_at: string | null },
  now: Date,
): 'active' | 'revoked' | 'expired' {
  if (row.revoked_at) return 'revoked'
  return new Date(row.expires_at) > now ? 'active' : 'expired'
}

/** Maximum allowed share link duration (1 year). Server-authoritative cap. */
export const MAX_SHARE_TTL_DAYS = 365

const DAY_MS = 24 * 3600 * 1000

/**
 * Resolve a share-link expiry ISO string, clamped to (now, now + 365d].
 * Accepts either a `days` count (preset/quick) or an explicit `expiresAt` ISO
 * (custom date / extend). A past/now `expiresAt` is floored to now+1min; an
 * over-a-year request is capped at now+365d. Server-authoritative.
 */
export function resolveShareExpiry(
  input: { days?: number; expiresAt?: string },
  now: Date,
): string {
  const maxMs = now.getTime() + MAX_SHARE_TTL_DAYS * DAY_MS
  const minMs = now.getTime() + 60 * 1000
  if (input.expiresAt) {
    const req = new Date(input.expiresAt).getTime()
    const clamped = Number.isFinite(req) ? Math.min(Math.max(req, minMs), maxMs) : minMs
    return new Date(clamped).toISOString()
  }
  const days = Math.min(Math.max(Math.round(input.days ?? DEFAULT_SHARE_TTL_DAYS), 1), MAX_SHARE_TTL_DAYS)
  return shareTokenExpiry(now, days)
}
