// lib/notifications/resend-webhook-verify.ts
//
// Hand-rolled Svix webhook signature verification for the Resend inbound
// webhook (app/api/webhooks/resend). No svix/resend npm dependency — the
// scheme is small and stable: HMAC-SHA256 over `${id}.${timestamp}.${body}`
// with the base64-decoded `whsec_` secret, base64 signature, multi-candidate
// `svix-signature` header (space-separated `v1,<sig>` entries, present during
// key rotation), ±5 minute timestamp tolerance against replays.
//
// Mirrors lib/notifications/unsubscribe-tokens.ts: timingSafeEqual with an
// explicit length check first (Buffer.from silently truncates bad base64, so
// timingSafeEqual could throw on length mismatch).
//
// Pure on purpose (secret + clock injected) so tests pin the documented Svix
// vector without env or fake timers.
import 'server-only'
import { createHmac, timingSafeEqual } from 'crypto'

const TOLERANCE_MS = 5 * 60 * 1000
const SECRET_PREFIX = 'whsec_'

export type ResendWebhookHeaders = {
  id: string | null
  timestamp: string | null
  signature: string | null
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: 'missing-headers' | 'bad-secret' | 'bad-timestamp' | 'stale-timestamp' | 'no-signature-match' }

export function verifyResendWebhook(opts: {
  payload: string
  headers: ResendWebhookHeaders
  secret: string
  nowMs: number
}): VerifyResult {
  const { payload, headers, secret, nowMs } = opts
  const { id, timestamp, signature } = headers
  if (!id || !timestamp || !signature) return { ok: false, reason: 'missing-headers' }

  if (!secret.startsWith(SECRET_PREFIX)) return { ok: false, reason: 'bad-secret' }
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64')
  if (key.length === 0) return { ok: false, reason: 'bad-secret' }

  const tsSeconds = Number(timestamp)
  if (!Number.isFinite(tsSeconds)) return { ok: false, reason: 'bad-timestamp' }
  if (Math.abs(nowMs - tsSeconds * 1000) > TOLERANCE_MS) return { ok: false, reason: 'stale-timestamp' }

  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${payload}`).digest()

  // Header may carry several space-separated candidates during secret
  // rotation; each is `v1,<base64>`. Any single match verifies.
  for (const candidate of signature.split(' ')) {
    if (!candidate.startsWith('v1,')) continue
    let given: Buffer
    try {
      given = Buffer.from(candidate.slice(3), 'base64')
    } catch {
      continue
    }
    if (given.length !== expected.length) continue
    try {
      if (timingSafeEqual(given, expected)) return { ok: true }
    } catch {
      continue
    }
  }
  return { ok: false, reason: 'no-signature-match' }
}
