import { describe, it, expect } from 'vitest'
import { shareTokenExpiry, isShareTokenUsable, DEFAULT_SHARE_TTL_DAYS, shareTokenStatus, resolveShareExpiry, MAX_SHARE_TTL_DAYS } from './share-token'

const now = new Date('2026-06-22T00:00:00.000Z')

describe('shareTokenExpiry', () => {
  it('defaults to 7 days from now', () => {
    expect(DEFAULT_SHARE_TTL_DAYS).toBe(7)
    expect(shareTokenExpiry(now)).toBe(new Date('2026-06-29T00:00:00.000Z').toISOString())
  })
  it('honors a custom day count', () => {
    expect(shareTokenExpiry(now, 30)).toBe(new Date('2026-07-22T00:00:00.000Z').toISOString())
  })
})

describe('isShareTokenUsable', () => {
  it('false when revoked', () => {
    expect(isShareTokenUsable({ expires_at: '2099-01-01T00:00:00Z', revoked_at: '2026-06-22T00:00:00Z' }, now)).toBe(false)
  })
  it('false when expired', () => {
    expect(isShareTokenUsable({ expires_at: '2026-06-21T00:00:00Z', revoked_at: null }, now)).toBe(false)
  })
  it('true when live and unrevoked', () => {
    expect(isShareTokenUsable({ expires_at: '2026-06-29T00:00:00Z', revoked_at: null }, now)).toBe(true)
  })
})

describe('shareTokenStatus', () => {
  const now = new Date('2026-06-22T00:00:00.000Z')
  it('revoked wins even if not yet expired', () => {
    expect(shareTokenStatus({ expires_at: '2026-07-01T00:00:00.000Z', revoked_at: '2026-06-21T00:00:00.000Z' }, now)).toBe('revoked')
  })
  it('expired when past expiry and not revoked', () => {
    expect(shareTokenStatus({ expires_at: '2026-06-21T00:00:00.000Z', revoked_at: null }, now)).toBe('expired')
  })
  it('active when unrevoked and unexpired', () => {
    expect(shareTokenStatus({ expires_at: '2026-07-01T00:00:00.000Z', revoked_at: null }, now)).toBe('active')
  })
})

describe('resolveShareExpiry', () => {
  const now = new Date('2026-06-23T00:00:00.000Z')
  const ms = (iso: string) => new Date(iso).getTime()

  it('uses days when no expiresAt (default 7)', () => {
    expect(resolveShareExpiry({}, now)).toBe('2026-06-30T00:00:00.000Z')
    expect(resolveShareExpiry({ days: 30 }, now)).toBe('2026-07-23T00:00:00.000Z')
  })
  it('clamps days to [1, 365]', () => {
    expect(ms(resolveShareExpiry({ days: 0 }, now))).toBe(ms('2026-06-24T00:00:00.000Z'))
    expect(ms(resolveShareExpiry({ days: 9999 }, now))).toBe(ms('2027-06-23T00:00:00.000Z'))
  })
  it('honors a custom expiresAt within range', () => {
    expect(resolveShareExpiry({ expiresAt: '2026-08-01T00:00:00.000Z' }, now))
      .toBe('2026-08-01T00:00:00.000Z')
  })
  it('caps a custom expiresAt over 1 year to now+365d', () => {
    expect(ms(resolveShareExpiry({ expiresAt: '2030-01-01T00:00:00.000Z' }, now)))
      .toBe(ms('2027-06-23T00:00:00.000Z'))
  })
  it('floors a past/now custom expiresAt to just after now', () => {
    const out = ms(resolveShareExpiry({ expiresAt: '2020-01-01T00:00:00.000Z' }, now))
    expect(out).toBeGreaterThan(now.getTime())
    expect(out).toBeLessThanOrEqual(now.getTime() + 2 * 60 * 1000)
  })
  it('exposes the 365-day cap', () => {
    expect(MAX_SHARE_TTL_DAYS).toBe(365)
  })
})
