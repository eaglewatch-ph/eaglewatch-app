// Signed, short-TTL cache of the middleware's profile gate verdict.
//
// middleware.ts re-reads `profiles` (status, roles, profile_form_submitted_at,
// last_accessibility_at) on EVERY authed request of EVERY role — every page,
// every soft navigation, every <Link> prefetch — purely to answer three
// yes/no questions: are you active, do you still owe the setup form or an
// accessibility report, and are you an admin. Those answers are stable
// minute-to-minute, so cache them the way the training gate already caches its
// verdict (lib/training/gate-cookie.ts) and only hit the DB on a miss.
//
// Edge-safe by construction: middleware runs on the edge runtime, so this
// module uses only Web Crypto (crypto.subtle) — no node:crypto, no
// server-only imports.
//
// Deliberate properties, mirroring the training gate:
// - ONLY the fully-clear verdict is cached. A user who is not active, still
//   owes the setup form, or still owes an accessibility report is never
//   written to the cookie — so activating an account, submitting the form and
//   filing a report all take effect on the very NEXT request. Only the reverse
//   (deactivating someone mid-session) can lag, by at most the TTL, and only
//   for page requests: a server-action POST reads the account live (#727),
//   except while an admin views as someone else.
// - Authorization does not rest on this. Every admin page and every gated
//   server action re-reads `profiles` live through getAdminAccess(); middleware
//   is a redirect convenience, not the authorization boundary. The worst a
//   stale `isAdmin: true` buys is reaching a page that then denies you.
// - Fail-open: missing secret ⇒ sign/verify return null ⇒ callers fall back to
//   the DB read. A misconfigured env var must never break requests.
// - The signature binds the payload to the user id — one user's cookie
//   replayed for another verifies false.

export const PROFILE_COOKIE_NAME = 'pf_verdict'
export const PROFILE_COOKIE_TTL_SECONDS = 60

/** The cached outcome of one profile gate evaluation (only ever a clear one). */
export interface ProfileVerdict {
  /** isAdminRole(profile.roles) — drives the /dashboard/admin redirect and the
   *  training-gate skip. Never an authorization decision on its own. */
  isAdmin: boolean
}

function getSecret(): string | null {
  const secret =
    process.env.TRAINING_GATE_COOKIE_SECRET || process.env.UNSUBSCRIBE_SECRET
  if (secret) return secret
  // Dev/test fallback mirrors the training gate cookie: deterministic locally,
  // never valid in production (prod without a secret ⇒ caching disabled).
  if (process.env.NODE_ENV !== 'production') return 'dev-profile-gate-secret'
  return null
}

const enc = new TextEncoder()

function b64urlEncode(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const out = new Uint8Array(new ArrayBuffer(bin.length))
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function hmacKey(secret: string, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage],
  )
}

/** Mint a signed cookie value, or null when no secret is configured. */
export async function signProfileCookie(
  userId: string,
  verdict: ProfileVerdict,
  nowMs: number,
): Promise<string | null> {
  const secret = getSecret()
  if (!secret) return null
  const payload = JSON.stringify({
    u: userId,
    exp: nowMs + PROFILE_COOKIE_TTL_SECONDS * 1000,
    a: verdict.isAdmin,
  })
  const payloadB64 = b64urlEncode(enc.encode(payload))
  const key = await hmacKey(secret, 'sign')
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64)))
  return `${payloadB64}.${b64urlEncode(sig)}`
}

/**
 * Verify a cookie value for this user. Returns the cached verdict, or null for
 * anything less than a fully valid, unexpired, same-user cookie.
 */
export async function verifyProfileCookie(
  value: string | null | undefined,
  userId: string,
  nowMs: number,
): Promise<ProfileVerdict | null> {
  const secret = getSecret()
  if (!secret || !value) return null
  const dot = value.indexOf('.')
  if (dot <= 0 || dot === value.length - 1) return null
  const payloadB64 = value.slice(0, dot)
  const sig = b64urlDecode(value.slice(dot + 1))
  if (!sig) return null
  const key = await hmacKey(secret, 'verify')
  // crypto.subtle.verify is constant-time — never compare digests manually.
  const ok = await crypto.subtle.verify('HMAC', key, sig, enc.encode(payloadB64))
  if (!ok) return null
  const payloadBytes = b64urlDecode(payloadB64)
  if (!payloadBytes) return null
  let parsed: { u?: unknown; exp?: unknown; a?: unknown }
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes))
  } catch {
    return null
  }
  if (parsed.u !== userId) return null
  if (typeof parsed.exp !== 'number' || parsed.exp <= nowMs) return null
  return { isAdmin: parsed.a === true }
}
