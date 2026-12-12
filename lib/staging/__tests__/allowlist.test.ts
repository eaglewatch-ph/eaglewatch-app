import { describe, expect, it } from 'vitest'
import { parseAllowlist, stagingAccessDecision } from '../allowlist'
import { verificationJwks } from '../verification-jwks'
import type { StagingEnv } from '../flag'
import { SUPABASE_JWKS } from '@/lib/supabase/jwks'

const STAGING = { APP_ENV: 'staging', VERCEL_TARGET_ENV: 'staging', STAGING_ALLOWED_EMAILS: 'Person@Example.test,\n other@example.test ,,' } as StagingEnv

describe('parseAllowlist', () => {
  it('splits on commas and newlines, trims, lowercases and drops empties', () => {
    expect([...parseAllowlist(STAGING.STAGING_ALLOWED_EMAILS)]).toEqual(['person@example.test', 'other@example.test'])
    expect(parseAllowlist(undefined).size).toBe(0)
  })
})

describe('stagingAccessDecision', () => {
  it('is not-staging off staging, whatever the user', () => {
    expect(stagingAccessDecision(null, {})).toBe('not-staging')
    expect(stagingAccessDecision({ email: 'x@example.test' }, {})).toBe('not-staging')
  })
  it('a listed email is allowed regardless of the case the token carries', () => {
    // Catches: an IT user locked out because Google returned a different casing than the list.
    expect(stagingAccessDecision({ email: 'PERSON@example.TEST' }, STAGING)).toBe('allowed')
  })
  it('an unlisted email, an email-less user and an empty list are denied', () => {
    // Catches: a signed-in stranger (or a token with no email claim) reaching live-data copies.
    expect(stagingAccessDecision({ email: 'stranger@example.test' }, STAGING)).toBe('denied')
    expect(stagingAccessDecision({ email: null }, STAGING)).toBe('denied')
    expect(stagingAccessDecision({ email: 'person@example.test' }, { ...STAGING, STAGING_ALLOWED_EMAILS: '' })).toBe('denied')
  })
  it('no session is anonymous', () => {
    expect(stagingAccessDecision(null, STAGING)).toBe('anonymous')
  })
})

describe('verificationJwks', () => {
  it('is undefined under staging (auth-js fetches the staging project\'s own keys) and the static set elsewhere', () => {
    // Catches: a staging deploy accepting a token minted by the live project because the live public key was baked in.
    expect(verificationJwks(STAGING)).toBeUndefined()
    expect(verificationJwks({})).toBe(SUPABASE_JWKS)
  })
})
