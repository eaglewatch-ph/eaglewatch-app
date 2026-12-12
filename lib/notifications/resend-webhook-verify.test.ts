// lib/notifications/resend-webhook-verify.test.ts
import { describe, it, expect } from 'vitest'
import { createHmac } from 'crypto'
import { verifyResendWebhook } from './resend-webhook-verify'

// Svix's documented test vector (docs.svix.com "verifying payloads"):
const VEC = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: '1614265330',
  payload: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
}
const VEC_NOW_MS = 1614265330 * 1000 // pin clock inside tolerance

/** Build a valid signature the same way the implementation must. */
function sign(secret: string, id: string, timestamp: string, payload: string): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
  const sig = createHmac('sha256', key).update(`${id}.${timestamp}.${payload}`).digest('base64')
  return `v1,${sig}`
}

function verify(overrides: Partial<Parameters<typeof verifyResendWebhook>[0]> = {}) {
  return verifyResendWebhook({
    payload: VEC.payload,
    headers: { id: VEC.id, timestamp: VEC.timestamp, signature: VEC.signature },
    secret: VEC.secret,
    nowMs: VEC_NOW_MS,
    ...overrides,
  })
}

describe('verifyResendWebhook', () => {
  it('accepts the documented Svix test vector', () => {
    expect(verify()).toEqual({ ok: true })
  })

  it('accepts when a valid signature is one of several space-separated candidates (key rotation)', () => {
    const sig = `v1,${'A'.repeat(43)}= ${VEC.signature}`
    expect(verify({ headers: { id: VEC.id, timestamp: VEC.timestamp, signature: sig } })).toEqual({ ok: true })
  })

  it('rejects a tampered payload', () => {
    expect(verify({ payload: '{"test": 999}' }).ok).toBe(false)
  })

  it('rejects a wrong secret', () => {
    expect(verify({ secret: 'whsec_' + Buffer.from('wrong-key-material-here!').toString('base64') }).ok).toBe(false)
  })

  it('rejects missing headers', () => {
    expect(verify({ headers: { id: null, timestamp: VEC.timestamp, signature: VEC.signature } })).toEqual({ ok: false, reason: 'missing-headers' })
    expect(verify({ headers: { id: VEC.id, timestamp: VEC.timestamp, signature: null } })).toEqual({ ok: false, reason: 'missing-headers' })
  })

  it('rejects a timestamp outside the ±5 minute window (both directions)', () => {
    expect(verify({ nowMs: VEC_NOW_MS + 6 * 60 * 1000 })).toEqual({ ok: false, reason: 'stale-timestamp' })
    expect(verify({ nowMs: VEC_NOW_MS - 6 * 60 * 1000 })).toEqual({ ok: false, reason: 'stale-timestamp' })
  })

  it('accepts a timestamp just inside the window', () => {
    expect(verify({ nowMs: VEC_NOW_MS + 4 * 60 * 1000 })).toEqual({ ok: true })
  })

  it('rejects a non-numeric timestamp', () => {
    expect(verify({ headers: { id: VEC.id, timestamp: 'nope', signature: VEC.signature } })).toEqual({ ok: false, reason: 'bad-timestamp' })
  })

  it('rejects a signature header with no v1 candidates', () => {
    expect(verify({ headers: { id: VEC.id, timestamp: VEC.timestamp, signature: 'v2,abcdef' } })).toEqual({ ok: false, reason: 'no-signature-match' })
  })

  it('rejects a truncated base64 signature without throwing (length-mismatch guard)', () => {
    expect(verify({ headers: { id: VEC.id, timestamp: VEC.timestamp, signature: 'v1,AAAA' } })).toEqual({ ok: false, reason: 'no-signature-match' })
  })

  it('rejects a malformed secret (no whsec_ prefix / empty key)', () => {
    expect(verify({ secret: 'not-a-secret' })).toEqual({ ok: false, reason: 'bad-secret' })
    expect(verify({ secret: 'whsec_' })).toEqual({ ok: false, reason: 'bad-secret' })
  })

  it('round-trips a signature built with the reference construction', () => {
    const payload = JSON.stringify({ type: 'email.delivered', data: { email_id: 'x' } })
    const id = 'msg_abc'
    const ts = String(Math.floor(VEC_NOW_MS / 1000))
    const signature = sign(VEC.secret, id, ts, payload)
    expect(verifyResendWebhook({ payload, headers: { id, timestamp: ts, signature }, secret: VEC.secret, nowMs: VEC_NOW_MS })).toEqual({ ok: true })
  })
})
