import { describe, it, expect } from 'vitest'
import { isTokenUsable } from '@/lib/dmc/sign-token'

describe('sign-token', () => {
  it('isTokenUsable rejects revoked, expired; accepts live', () => {
    const future = '2099-01-01T00:00:00Z'
    const past = '2000-01-01T00:00:00Z'
    expect(isTokenUsable({ expires_at: future, revoked_at: null }, new Date('2026-01-01T00:00:00Z'))).toBe(true)
    expect(isTokenUsable({ expires_at: past, revoked_at: null }, new Date('2026-01-01T00:00:00Z'))).toBe(false)
    expect(isTokenUsable({ expires_at: future, revoked_at: '2026-01-01T00:00:00Z' }, new Date('2026-01-02T00:00:00Z'))).toBe(false)
  })
})
