import { describe, expect, it } from 'vitest'
import { decodeSessionExpiresAt } from '@/lib/offline/session-cookie'

const KEY = 'sb-abc-auth-token'
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (payload: object) => `${b64url({ alg: 'HS256' })}.${b64url(payload)}.sig`
const cookie = (session: object, key = KEY) => `${key}=${encodeURIComponent(JSON.stringify(session))}`
const session = (extra: object = {}, claims: object = {}) =>
  ({ access_token: jwt({ sub: 'u1', ...claims }), user: { id: 'u1' }, ...extra })

describe('decodeSessionExpiresAt', () => {
  it('reads the stored expires_at (epoch seconds)', () => {
    expect(decodeSessionExpiresAt(cookie(session({ expires_at: 1_900_000_000 })), KEY)).toBe(1_900_000_000)
  })
  it('falls back to the access token exp claim', () => {
    expect(decodeSessionExpiresAt(cookie(session({}, { exp: 1_800_000_000 })), KEY)).toBe(1_800_000_000)
  })
  it('null when neither is readable, or there is no session', () => {
    expect(decodeSessionExpiresAt(cookie(session()), KEY)).toBeNull()
    expect(decodeSessionExpiresAt('', KEY)).toBeNull()
    expect(decodeSessionExpiresAt(`${KEY}=not-json`, KEY)).toBeNull()
  })
  it('null for a torn write (token names another user) and for a non-numeric expiry', () => {
    expect(decodeSessionExpiresAt(cookie({ access_token: jwt({ sub: 'u2' }), user: { id: 'u1' }, expires_at: 1_900_000_000 }), KEY)).toBeNull()
    expect(decodeSessionExpiresAt(cookie(session({ expires_at: 'soon' })), KEY)).toBeNull()
  })
})
