// Signed, short-TTL cache of the middleware training-gate verdict.
//
// training_gate_inputs() was the app's #1 RPC by call count (272k/window)
// because the middleware re-evaluates the gate on EVERY non-admin /dashboard
// request — including <Link> prefetches and soft navigations. The verdict is
// stable minute-to-minute, so we cache it in an HMAC-signed httpOnly cookie
// and only hit the RPC when the cookie is missing/expired (≈1/min/user).
//
// Edge-safe by construction: middleware runs on the edge runtime, so this
// module uses only Web Crypto (crypto.subtle) — no node:crypto, no
// server-only imports.
//
// Deliberate properties:
// - Locked verdicts are NEVER cached (callers don't sign them): a guard who
//   finishes training must not stay locked out for the TTL, and locked users
//   sit on duty-safe paths (no RPC) anyway.
// - Fail-open: missing secret ⇒ sign/verify return null ⇒ callers fall back
//   to the RPC. A misconfigured env var must never break requests.
// - The signature binds the payload to the user id — one user's cookie
//   replayed for another verifies false.

export const GATE_COOKIE_NAME = 'tg_verdict'
export const GATE_COOKIE_TTL_SECONDS = 60

// The cached outcome of one gate evaluation (never a locked one).
export interface GateVerdict {
  /** decision.applies || retro.applies — drives the /dashboard soft-land redirect. */
  applies: boolean
  /** encodeGate() header value when the soft banner shows, else null. */
  gateHeader: string | null
  /** encodeRetro() header value when the retro banner shows, else null. */
  retroHeader: string | null
}

function getSecret(): string | null {
  const secret =
    process.env.TRAINING_GATE_COOKIE_SECRET || process.env.UNSUBSCRIBE_SECRET
  if (secret) return secret
  // Dev/test fallback mirrors unsubscribe-tokens: deterministic locally,
  // never valid in production (prod without a secret ⇒ caching disabled).
  if (process.env.NODE_ENV !== 'production') return 'dev-training-gate-secret'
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
export async function signGateCookie(
  userId: string,
  verdict: GateVerdict,
  nowMs: number,
): Promise<string | null> {
  const secret = getSecret()
  if (!secret) return null
  const payload = JSON.stringify({
    u: userId,
    exp: nowMs + GATE_COOKIE_TTL_SECONDS * 1000,
    a: verdict.applies,
    g: verdict.gateHeader,
    r: verdict.retroHeader,
  })
  const payloadB64 = b64urlEncode(enc.encode(payload))
  const key = await hmacKey(secret, 'sign')
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64)))
  return `${payloadB64}.${b64urlEncode(sig)}`
}

/**
 * Verify a cookie value for this user. Returns the cached verdict, or null
 * for anything less than a fully valid, unexpired, same-user cookie.
 */
export async function verifyGateCookie(
  value: string | null | undefined,
  userId: string,
  nowMs: number,
): Promise<GateVerdict | null> {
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
  let parsed: { u?: unknown; exp?: unknown; a?: unknown; g?: unknown; r?: unknown }
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes))
  } catch {
    return null
  }
  if (parsed.u !== userId) return null
  if (typeof parsed.exp !== 'number' || parsed.exp <= nowMs) return null
  return {
    applies: parsed.a === true,
    gateHeader: typeof parsed.g === 'string' ? parsed.g : null,
    retroHeader: typeof parsed.r === 'string' ? parsed.r : null,
  }
}
