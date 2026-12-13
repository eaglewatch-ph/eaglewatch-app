// lib/notifications/unsubscribe-tokens.ts
//
// Sign + verify the per-email unsubscribe links rendered into Resend
// emails. The token is the only credential the user holds when clicking
// "Unsubscribe" from their inbox — there is no auth on the unsubscribe
// page, so the HMAC is what proves the email originated from us.
//
// Token shape (base64url):
//   <userId>|<kindOrAll>|<issuedAtMs>|<sigHex>
//
// HMAC-SHA256 over the leading 3 fields. `kindOrAll` is either a known
// NotificationKind or the literal string "all" for unsubscribe-everything.
//
// Expiry: 90 days from `issuedAtMs`. Long enough that quarterly digests
// remain clickable, short enough that a forwarded email from a year ago
// can't unsubscribe a user. Replay within the window is allowed —
// unsubscribe is idempotent.
//
// Secret: UNSUBSCRIBE_SECRET. Falls back to a deterministic dev string
// in non-production environments so local-dev links work without env
// setup. In production the absence of the env var is a hard error on
// the SIGN path (we refuse to mint tokens with the public dev fallback,
// which would otherwise be forgeable by anyone). Verify still calls
// getSecret() — if the env var is missing in prod, every verification
// returns null and the user sees "invalid link" instead of a forged
// unsubscribe succeeding.

import 'server-only'
import { createHmac, timingSafeEqual } from 'crypto'
import { NOTIFICATION_KINDS, type NotificationKind } from '@/lib/guard-requests/types'

const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000 // 90 days
const ALL_TOKEN = 'all'

function getSecret(): string {
  const secret = process.env.UNSUBSCRIBE_SECRET
  if (secret) return secret
  if (process.env.NODE_ENV === 'production') {
    throw new Error('UNSUBSCRIBE_SECRET is required in production')
  }
  return 'dev-unsubscribe-secret-do-not-use-in-prod'
}

function b64urlEncode(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(s: string): Buffer {
  // Pad back to a multiple of 4 before std-base64 decode.
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

function sign(payload: string): string {
  return createHmac('sha256', getSecret()).update(payload).digest('hex')
}

export type UnsubscribeKindArg = NotificationKind | typeof ALL_TOKEN

export function signUnsubscribeToken(
  userId: string,
  kindOrAll: UnsubscribeKindArg,
  /** Signing time in ms; default now. A caller that must re-render an email byte for byte later passes the stored time (a past time only shortens the 90-day window by that gap). */
  issuedAtMs?: number,
): string {
  // clock-render-ok: server-only module (imports 'server-only', so no client render reads it); the signing time is a server clock
  const issuedAt = issuedAtMs ?? Date.now()
  const payload = `${userId}|${kindOrAll}|${issuedAt}`
  const sig = sign(payload)
  return b64urlEncode(`${payload}|${sig}`)
}

export type VerifiedUnsubscribe = {
  userId: string
  /** 'all' means unsubscribe from every optional kind, not a single kind. */
  kind: UnsubscribeKindArg
  issuedAt: number
}

export function verifyUnsubscribeToken(token: string): VerifiedUnsubscribe | null {
  if (!token) return null
  let decoded: string
  try {
    decoded = b64urlDecode(token).toString('utf8')
  } catch {
    return null
  }
  const parts = decoded.split('|')
  if (parts.length !== 4) return null
  const [userId, kind, issuedAtStr, sigHex] = parts

  // Constant-time signature check to keep equal-prefix attacks off the table.
  // sign() can throw in production when UNSUBSCRIBE_SECRET is missing —
  // swallow so the caller sees an unverifiable token (not a 500).
  let expectedSig: string
  try {
    expectedSig = sign(`${userId}|${kind}|${issuedAtStr}`)
  } catch {
    return null
  }
  if (sigHex.length !== expectedSig.length) return null
  try {
    if (!timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expectedSig, 'hex'))) {
      return null
    }
  } catch {
    // Buffer.from('not-hex', 'hex') silently truncates so timingSafeEqual
    // could throw on length mismatch in edge cases.
    return null
  }

  const issuedAt = Number(issuedAtStr)
  if (!Number.isFinite(issuedAt)) return null
  // Reject far-future tokens too (clock-skew is bounded, anything > +1d is suspect).
  if (issuedAt > Date.now() + 24 * 60 * 60 * 1000) return null
  if (Date.now() - issuedAt > MAX_AGE_MS) return null

  // Validate kind against the allowlist so an attacker can't smuggle an
  // arbitrary string into the prefs UPDATE path.
  if (kind !== ALL_TOKEN && !NOTIFICATION_KINDS.includes(kind as NotificationKind)) {
    return null
  }

  return { userId, kind: kind as UnsubscribeKindArg, issuedAt }
}

export const UNSUBSCRIBE_ALL = ALL_TOKEN
