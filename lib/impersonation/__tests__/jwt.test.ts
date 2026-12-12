// Edit history (#2746, F-3): an impersonated session's edits are recorded as the target AND the super admin behind it.
import { describe, it, expect, beforeEach } from 'vitest'
import { decodeJwt } from 'jose'
import { signSupabaseJwt } from '../jwt'

beforeEach(() => {
  process.env.SUPABASE_JWT_SECRET = 'a-test-secret-that-is-long-enough-for-hs256-signing'
})

describe('signSupabaseJwt', () => {
  // Without the claim the trigger cannot say who was really behind an impersonated edit (the history would blame the target alone).
  it('carries the impersonating admin as the ew_impersonator claim, and keeps sub = the target', async () => {
    const { accessToken } = await signSupabaseJwt({
      userId: 'b4d5b4d5-0000-4000-8000-0000000000a1', email: 't@example.test', impersonatorId: 'b4d5b4d5-0000-4000-8000-0000000000a9',
    })
    const claims = decodeJwt(accessToken)
    expect(claims.ew_impersonator).toBe('b4d5b4d5-0000-4000-8000-0000000000a9')
    expect(claims.sub).toBe('b4d5b4d5-0000-4000-8000-0000000000a1')
  })

  it('adds no claim when nobody is impersonating', async () => {
    const { accessToken } = await signSupabaseJwt({ userId: 'b4d5b4d5-0000-4000-8000-0000000000a1', email: 't@example.test' })
    expect('ew_impersonator' in decodeJwt(accessToken)).toBe(false)
  })
})
