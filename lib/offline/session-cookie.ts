import { isChunkLike, stringFromBase64URL } from '@supabase/ssr'

// Who does THIS browser's auth cookie say is signed in, right now?
//
// Admission rule A0 (spec Part A): per-user offline data is used only when this
// read says `user` with the id the data was stamped with. `unknown` and
// `signed-out` close everything. Nothing persisted ever admits.
//
// Threat model: this protects the ordinary next person on a shared phone. It is not
// authentication. Anyone who can run script or edit cookies on the phone can name
// any user, and can read IndexedDB/localStorage directly.
//
// Design rules:
// - SYNCHRONOUS. No getSession(), no network, no storage, no await: the library's
//   `combineChunks` is async (chunker.js), so the chunk join is re-implemented here
//   with the same rule, using only the library's sync exports. A parity test pins it.
// - Expired is fine: the access token's `expires_at` is ignored. The cookie names a
//   user; whether the server will still serve them is a different question.
// - The cookie is the only source. The impersonation backup cookie
//   (`eaglewatch_imp_backup[.n]`) is never parsed: it is not chunk-like for the auth key.
// - Fail closed. Anything torn, duplicated, corrupt or inconsistent is `unknown`.
// - Never log cookie text or error messages (h14). This file does not log at all.

export type LocalSession = { kind: 'user'; id: string } | { kind: 'signed-out' } | { kind: 'unknown' }

const UNKNOWN: LocalSession = { kind: 'unknown' }
const SIGNED_OUT: LocalSession = { kind: 'signed-out' }
const BASE64_PREFIX = 'base64-' // the library's cookie value prefix (cookies.js)

/** The cookie name the library writes the session under: same rule as supabase-js. */
export function authStorageKey(supabaseUrl: string): string {
  return `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`
}

/** Synchronous twin of the library's async `combineChunks`: the exact key wins when
 *  non-empty, else `key.0`, `key.1`, … until the first missing/empty one. */
export function combineChunksSync(
  key: string,
  retrieve: (name: string) => string | null | undefined,
): string | null {
  const whole = retrieve(key)
  if (whole) return whole
  const parts: string[] = []
  for (let i = 0; ; i++) {
    const part = retrieve(`${key}.${i}`)
    if (!part) break
    parts.push(part)
  }
  return parts.length > 0 ? parts.join('') : null
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value // same fallback as the `cookie` package the library parses with
  }
}

/** The session cookies for `storageKey` (`key` and `key.<n>`), or null when a name
 *  repeats (the browser can hold two cookies of one name under different paths). */
function readSessionCookies(cookieString: string, storageKey: string): Map<string, string> | null {
  const found = new Map<string, string>()
  for (const pair of cookieString.split(';')) {
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    const name = pair.slice(0, eq).trim()
    if (!isChunkLike(name, storageKey)) continue
    if (found.has(name)) return null
    let value = pair.slice(eq + 1).trim()
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    found.set(name, safeDecodeURIComponent(value))
  }
  return found
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** A JWT's payload, decoded WITHOUT checking the signature. Only ever used to cross-check
 *  `user.id` and to tell two sessions of one user apart; never as a source of identity. */
function unverifiedJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const payload: unknown = JSON.parse(stringFromBase64URL(parts[1]))
  return isRecord(payload) ? payload : null
}

function unverifiedJwtSub(token: unknown): string | null {
  const payload = unverifiedJwtPayload(token)
  return payload && typeof payload.sub === 'string' ? payload.sub : null
}

type Decoded = { session: LocalSession; accessToken?: string; expiresAt?: number }

function decodeSession(cookieString: string, storageKey: string): Decoded {
  try {
    const cookies = readSessionCookies(cookieString, storageKey)
    if (!cookies) return { session: UNKNOWN } // duplicate names
    if (cookies.size === 0) return { session: SIGNED_OUT } // includes a lone `<key>-code-verifier`
    const joined = combineChunksSync(storageKey, (name) => cookies.get(name))
    if (!joined) return { session: UNKNOWN } // cookies present but nothing joins (e.g. no `.0`)
    const json = joined.startsWith(BASE64_PREFIX)
      ? stringFromBase64URL(joined.substring(BASE64_PREFIX.length))
      : joined
    const session: unknown = JSON.parse(json)
    if (!isRecord(session) || !isRecord(session.user)) return { session: UNKNOWN }
    const id = session.user.id
    if (typeof id !== 'string' || id === '') return { session: UNKNOWN }
    // Cross-check against a torn write: the library rewrites chunks in index order,
    // so mid-write can be `new.0 + old.1` -- valid JSON naming one user with the
    // other user's token. A mismatch is `unknown`, never a fallback to either.
    if (unverifiedJwtSub(session.access_token) !== id) return { session: UNKNOWN }
    const storedExpiry = session.expires_at
    return {
      session: { kind: 'user', id }, accessToken: session.access_token as string,
      ...(typeof storedExpiry === 'number' && Number.isFinite(storedExpiry) ? { expiresAt: storedExpiry } : {}),
    }
  } catch {
    return { session: UNKNOWN }
  }
}

/** Pure: decide the session user from a `document.cookie` string. Never throws. */
export function decodeSessionUser(cookieString: string, storageKey: string): LocalSession {
  return decodeSession(cookieString, storageKey).session
}

/**
 * Pure: which SESSION of the signed-in user does this cookie carry? The access token's
 * `session_id` claim (the auth session the token belongs to; it survives token refreshes
 * and changes on every new sign-in). Same parse, same torn-write cross-check as
 * `decodeSessionUser`. `null` when no user is readable or the claim is missing: callers
 * that bind something to a session (the sign-out latch) must then fail closed. Never throws.
 */
export function decodeSessionId(cookieString: string, storageKey: string): string | null {
  try {
    const { accessToken } = decodeSession(cookieString, storageKey)
    if (accessToken === undefined) return null
    const claim = unverifiedJwtPayload(accessToken)?.session_id
    return typeof claim === 'string' && claim !== '' ? claim : null
  } catch {
    return null
  }
}

/**
 * Pure: when does the access token in this cookie expire (epoch SECONDS)? The stored `expires_at`, else the token's
 * `exp` claim. Same parse and torn-write cross-check as `decodeSessionUser`. `null` when unreadable: callers must then
 * not assume anything about the expiry. Used only to tell "supabase-js is refreshing an almost-expired token" from a
 * stuck auth lock (lib/supabase/auth-lock-health.ts). Never throws.
 */
export function decodeSessionExpiresAt(cookieString: string, storageKey: string): number | null {
  try {
    const { accessToken, expiresAt } = decodeSession(cookieString, storageKey)
    if (accessToken === undefined) return null
    if (expiresAt !== undefined) return expiresAt
    const exp = unverifiedJwtPayload(accessToken)?.exp
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : null
  } catch {
    return null
  }
}

/** Read NOW, synchronously, from `document.cookie`. No document or any failure -> null. */
export function localSessionExpiresAt(): number | null {
  try {
    if (typeof document === 'undefined') return null
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    if (!url) return null
    return decodeSessionExpiresAt(document.cookie, authStorageKey(url))
  } catch {
    return null
  }
}

/** Read NOW, synchronously, from `document.cookie`. No document or any failure -> null. */
export function localSessionId(): string | null {
  try {
    if (typeof document === 'undefined') return null
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    if (!url) return null
    return decodeSessionId(document.cookie, authStorageKey(url))
  } catch {
    return null
  }
}

