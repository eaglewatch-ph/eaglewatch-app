import { describe, expect, it } from 'vitest'
import { isStaging, stagingConfigProblem, LIVE_APP_HOST, type StagingEnv } from '../flag'
import { VERCEL_HOST } from '@/lib/app-host'
import { isOutboundAllowed } from '../outbound-policy'
import { SUPABASE_JWKS_REF } from '@/lib/supabase/jwks'

// Synthetic values only (public repo). The live ref / host are the two public constants named in code.
const STAGING_ENV = {
  APP_ENV: 'staging',
  VERCEL_TARGET_ENV: 'staging',
  STAGING_SUPABASE_REF: 'staging-ref-example',
  NEXT_PUBLIC_SUPABASE_URL: 'https://staging-ref-example.supabase.co',
  NEXT_PUBLIC_APP_URL: 'https://staging.example.test',
  APP_URL: 'https://staging.example.test',
} as StagingEnv
const withEnv = (over: Record<string, string | undefined>): StagingEnv => ({ ...STAGING_ENV, ...over }) as StagingEnv

describe('isStaging', () => {
  it('is true when both signals say staging, or when only one does (flag_mismatch is handled as a config problem)', () => {
    // Catches: an omitted APP_ENV switching every guard off on a real staging deploy.
    expect(isStaging(STAGING_ENV)).toBe(true)
    expect(isStaging({ APP_ENV: 'staging' })).toBe(true)
    expect(isStaging({ VERCEL_TARGET_ENV: 'staging' })).toBe(true)
  })
  it('is false for anything else, including a different case', () => {
    // Catches: "Staging" or a production deploy switching the guards on (or a guess at casing).
    expect(isStaging({})).toBe(false)
    expect(isStaging({ APP_ENV: 'Staging' })).toBe(false)
    expect(isStaging({ APP_ENV: 'production', VERCEL_TARGET_ENV: 'production' })).toBe(false)
  })
})

describe('stagingConfigProblem', () => {
  it('is null off staging and for a consistent staging config', () => {
    expect(stagingConfigProblem({})).toBeNull()
    expect(stagingConfigProblem(STAGING_ENV)).toBeNull()
  })
  it('flags a missing staging ref', () => {
    expect(stagingConfigProblem(withEnv({ STAGING_SUPABASE_REF: undefined }))).toBe('staging_ref_missing')
  })
  it('flags a Supabase URL that is not the staging project (a staging deploy given another project\'s URL)', () => {
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_SUPABASE_URL: 'https://other-ref-example.supabase.co' }))).toBe('supabase_url_mismatch')
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_SUPABASE_URL: undefined }))).toBe('supabase_url_mismatch')
  })
  it('flags a staging ref equal to the project the static JWKS belongs to (the live one)', () => {
    expect(stagingConfigProblem(withEnv({
      STAGING_SUPABASE_REF: SUPABASE_JWKS_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${SUPABASE_JWKS_REF}.supabase.co`,
    }))).toBe('staging_ref_is_live')
  })
  it('flags a missing app URL and an app URL on the live host', () => {
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_APP_URL: undefined }))).toBe('app_url_missing')
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_APP_URL: `https://${LIVE_APP_HOST}` }))).toBe('app_url_is_live')
  })
  it('validates BOTH app URL variables, and both live hosts (ewiapp and the Vercel default address)', () => {
    // Catches: share/signing links built from the one variable that is unset or still live handing testers links to the live app.
    expect(stagingConfigProblem(withEnv({ APP_URL: undefined }))).toBe('app_url_missing')
    expect(stagingConfigProblem(withEnv({ APP_URL: `https://${LIVE_APP_HOST}` }))).toBe('app_url_is_live')
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_APP_URL: `https://${VERCEL_HOST}` }))).toBe('app_url_is_live')
    expect(stagingConfigProblem(withEnv({ APP_URL: `https://${VERCEL_HOST}` }))).toBe('app_url_is_live')
  })
  it('requires https for the Supabase URL (the service-role key goes to it on the first maintenance read)', () => {
    // Catches: an operator typo of http:// passing the host check and sending the key in plaintext.
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_SUPABASE_URL: 'http://staging-ref-example.supabase.co' }))).toBe('supabase_url_mismatch')
  })
  it('flag_mismatch: exactly one of the two signals says staging', () => {
    // Catches: a deploy where one flag was forgotten running with live-style behaviour half on.
    expect(stagingConfigProblem(withEnv({ VERCEL_TARGET_ENV: 'production' }))).toBe('flag_mismatch')
    expect(stagingConfigProblem(withEnv({ APP_ENV: undefined }))).toBe('flag_mismatch')
  })
})

describe('isOutboundAllowed', () => {
  it('allows everything off staging', () => {
    expect(isOutboundAllowed('https://api.resend.com/emails', { method: 'POST' }, {})).toBe(true)
  })

  it.each([
    'https://api.resend.com/emails',
    'https://forms.office.com/formapi/api/x',
    'https://maps.googleapis.com/maps/api/geocode/json',
    'https://routes.googleapis.com/directions/v2:computeRoutes',
    'https://places.googleapis.com/v1/places:searchText',
    'https://sheets.googleapis.com/v4/spreadsheets/x',
    'https://oauth2.googleapis.com/token',
    'https://api.anthropic.com/v1/messages',
    'https://api.semaphore.co/api/v4/messages',
    'https://api.sms-provider.example/send',
    // suffix trick: the staging host name as a prefix of an attacker host
    'https://staging-ref-example.supabase.co.attacker.test/rest/v1/x',
    'https://attacker.test/staging-ref-example.supabase.co',
    'https://staging.example.test.attacker.test/',
  ])('denies %s under staging', (url) => {
    // Catches: a send to a person or a paid/outbound API leaving staging (RF1, Fable SMS finding).
    expect(isOutboundAllowed(url, { method: 'POST' }, STAGING_ENV)).toBe(false)
    expect(isOutboundAllowed(url, { method: 'GET' }, STAGING_ENV)).toBe(false)
  })

  it.each([
    'https://staging-ref-example.supabase.co/rest/v1/profiles',
    'https://staging-ref-example.storage.supabase.co/storage/v1/s3',
    'https://staging.example.test/api/x',
    'https://o123.ingest.sentry.io/api/1/envelope/',
    'https://o123.ingest.us.sentry.io/api/1/envelope/',
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    'http://localhost:4000/x',
    'http://127.0.0.1:55321/x',
  ])('allows %s under staging', (url) => {
    expect(isOutboundAllowed(url, { method: 'POST' }, STAGING_ENV)).toBe(true)
  })

  it('STAGING_EXTRA_OUTBOUND_HOSTS cannot re-admit a message or form provider', () => {
    // Catches: an operator adding the SMS or email provider as an "extra" host and texting or emailing real people from staging.
    const env = withEnv({ STAGING_EXTRA_OUTBOUND_HOSTS: 'api.semaphore.co, api.resend.com, forms.office.com, sheets.googleapis.com, neutral.example.test' })
    for (const host of ['api.semaphore.co', 'api.resend.com', 'forms.office.com', 'sheets.googleapis.com']) {
      expect(isOutboundAllowed(`https://${host}/x`, { method: 'POST' }, env), host).toBe(false)
    }
    expect(isOutboundAllowed('https://neutral.example.test/x', { method: 'POST' }, env)).toBe(true)
  })

  it('R2-B4: a message provider stays denied even when APP_URL (the app-host exception) names it', () => {
    // Catches: a mistyped APP_URL=https://api.semaphore.co passing the config check and re-admitting the SMS provider, so staging texts a real person.
    for (const host of ['api.semaphore.co', 'api.resend.com']) {
      const env = withEnv({ APP_URL: `https://${host}` })
      expect(stagingConfigProblem(env), host).toBeNull()
      expect(isOutboundAllowed(`https://${host}/x`, { method: 'POST' }, env), host).toBe(false)
    }
  })

  it('R3-B2: a trailing DNS dot does not slip past the never-allowed list, in a URL, in the extra hosts, or in APP_URL', () => {
    // Catches: https://api.semaphore.co./ (the same DNS name) missing the denylist and texting a real person from staging.
    const url = 'https://api.semaphore.co./api/v4/messages'
    expect(isOutboundAllowed(url, { method: 'POST' }, STAGING_ENV)).toBe(false)
    expect(isOutboundAllowed(url, { method: 'POST' }, withEnv({ STAGING_EXTRA_OUTBOUND_HOSTS: 'api.semaphore.co.' }))).toBe(false)
    expect(isOutboundAllowed(url, { method: 'POST' }, withEnv({ APP_URL: 'https://api.semaphore.co.' }))).toBe(false)
    // A dotted entry still admits its (undotted or dotted) neutral host.
    const extra = withEnv({ STAGING_EXTRA_OUTBOUND_HOSTS: 'neutral.example.test.' })
    expect(isOutboundAllowed('https://neutral.example.test/x', {}, extra)).toBe(true)
    expect(isOutboundAllowed('https://neutral.example.test./x', {}, extra)).toBe(true)
  })
  it('R3-F2: a dotted live app URL is still the live app (app_url_is_live)', () => {
    // Catches: APP_URL=https://ewiapp.eaglewatch.ph. passing the config check and pointing staging links at the live app.
    expect(stagingConfigProblem(withEnv({ APP_URL: `https://${LIVE_APP_HOST}.` }))).toBe('app_url_is_live')
    expect(stagingConfigProblem(withEnv({ NEXT_PUBLIC_APP_URL: `https://${VERCEL_HOST}.` }))).toBe('app_url_is_live')
  })

  it('allows hosts listed in STAGING_EXTRA_OUTBOUND_HOSTS', () => {
    const env = withEnv({ STAGING_EXTRA_OUTBOUND_HOSTS: 'extra.example.test, other.example.test' })
    expect(isOutboundAllowed('https://other.example.test/x', {}, env)).toBe(true)
    expect(isOutboundAllowed('https://third.example.test/x', {}, env)).toBe(false)
  })

  it('denies everything, even the configured Supabase host, when there is a config problem', () => {
    // Catches: a crossed config still talking to whatever it was pointed at.
    const bad = withEnv({ NEXT_PUBLIC_APP_URL: undefined })
    expect(isOutboundAllowed('https://staging-ref-example.supabase.co/rest/v1/x', { method: 'GET' }, bad)).toBe(false)
    expect(isOutboundAllowed('http://localhost:4000/x', { method: 'GET' }, bad)).toBe(false)
  })

  it('denies a malformed URL and a non-http scheme', () => {
    expect(isOutboundAllowed('not a url', {}, STAGING_ENV)).toBe(false)
    expect(isOutboundAllowed('ftp://staging.example.test/x', {}, STAGING_ENV)).toBe(false)
  })

  describe('the live storage host (Rev 4 item 1)', () => {
    const live = `https://${SUPABASE_JWKS_REF}.supabase.co`
    it('allows a GET (and HEAD) of a public storage object so server-side PDF renderers can read stored photos', () => {
      expect(isOutboundAllowed(`${live}/storage/v1/object/public/photos/a.png`, { method: 'GET' }, STAGING_ENV)).toBe(true)
      expect(isOutboundAllowed(`${live}/storage/v1/object/public/photos/a.png`, {}, STAGING_ENV)).toBe(true)
      expect(isOutboundAllowed(`${live}/storage/v1/object/public/photos/a.png`, { method: 'HEAD' }, STAGING_ENV)).toBe(true)
    })
    it('denies any other method on a public object path', () => {
      // Catches: staging writing to live storage through the one live path that is open.
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        expect(isOutboundAllowed(`${live}/storage/v1/object/public/photos/a.png`, { method }, STAGING_ENV)).toBe(false)
      }
    })
    it('denies any other path on the live host, including private objects, REST, auth and a traversal out of the public prefix', () => {
      // Catches: staging reading live data or minting live sessions.
      for (const p of ['/storage/v1/object/photos/a.png', '/storage/v1/object/sign/photos/a.png', '/rest/v1/profiles', '/auth/v1/token',
        '/storage/v1/object/public/../../../rest/v1/profiles', '/storage/v1/object/public/%2e%2e/%2e%2e/rest/v1/profiles',
        '/storage/v1/object/publicx/a.png']) {
        expect(isOutboundAllowed(`${live}${p}`, { method: 'GET' }, STAGING_ENV)).toBe(false)
      }
    })
  })
})
