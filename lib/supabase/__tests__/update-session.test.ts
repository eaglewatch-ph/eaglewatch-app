import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const mockGetClaims = vi.fn()

vi.mock('@supabase/ssr', async (orig) => ({
  ...(await orig<typeof import('@supabase/ssr')>()),
  createServerClient: () => ({
    auth: { getClaims: (...a: unknown[]) => mockGetClaims(...a) },
  }),
}))

// Short timeout so the hang test doesn't wait 5s. Must be set before the
// module is imported (the constant is read at module load).
process.env.MIDDLEWARE_AUTH_TIMEOUT_MS = '100'
const { updateSession } = await import('@/lib/supabase/middleware')

function makeReq(): NextRequest {
  return new NextRequest('http://localhost/dashboard')
}

beforeEach(() => {
  mockGetClaims.mockReset()
  // The project's cookie name derives from this URL (first hostname label): `sb-test-auth-token`.
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://test.supabase.co')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('updateSession local JWT verification', () => {
  it('maps verified claims to a user', async () => {
    mockGetClaims.mockResolvedValue({
      data: {
        claims: { sub: 'user-1', email: 'a@b.ph', role: 'authenticated' },
        header: { alg: 'ES256' },
      },
      error: null,
    })
    const { user, authOutage } = await updateSession(makeReq())
    expect(user).toEqual({ id: 'user-1', email: 'a@b.ph' })
    expect(authOutage).toBe(false)
    // Static JWKS is passed so verification never fetches the endpoint.
    expect(mockGetClaims.mock.calls[0][1]).toMatchObject({
      jwks: { keys: [expect.objectContaining({ alg: 'ES256' })] },
    })
  })

  // Failure caught: the middleware's view-as exception never (or always) applying because the verified claim is not passed on.
  it('reports the ew_impersonator claim of the verified token as impersonated, and its absence as not', async () => {
    mockGetClaims.mockResolvedValue({ data: { claims: { sub: 'user-1', ew_impersonator: 'admin-1' } }, error: null })
    expect((await updateSession(makeReq())).impersonated).toBe(true)
    mockGetClaims.mockResolvedValue({ data: { claims: { sub: 'user-1' } }, error: null })
    expect((await updateSession(makeReq())).impersonated).toBe(false)
  })

  it('returns a null user (not an outage) when signed out', async () => {
    mockGetClaims.mockResolvedValue({ data: null, error: null })
    const { user, authOutage } = await updateSession(makeReq())
    expect(user).toBeNull()
    expect(authOutage).toBe(false)
  })

  it('returns a null user (not an outage) on a non-transient auth error', async () => {
    mockGetClaims.mockResolvedValue({
      data: null,
      error: { name: 'AuthApiError', status: 401, message: 'invalid refresh token' },
    })
    const { user, authOutage } = await updateSession(makeReq())
    expect(user).toBeNull()
    expect(authOutage).toBe(false)
  })

  it('flags an outage on a transient (retryable) auth error', async () => {
    mockGetClaims.mockResolvedValue({
      data: null,
      error: { name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' },
    })
    const { user, authOutage } = await updateSession(makeReq())
    expect(user).toBeNull()
    expect(authOutage).toBe(true)
  })

  it('flags an outage on a 5xx auth error', async () => {
    mockGetClaims.mockResolvedValue({
      data: null,
      error: { name: 'AuthApiError', status: 502, message: 'bad gateway' },
    })
    const { authOutage } = await updateSession(makeReq())
    expect(authOutage).toBe(true)
  })

  it('fails fast with an outage when the auth path hangs past the timeout', async () => {
    mockGetClaims.mockImplementation(() => new Promise(() => {}))  // never resolves
    const started = Date.now()
    const { user, authOutage } = await updateSession(makeReq())
    expect(Date.now() - started).toBeLessThan(2000)
    expect(user).toBeNull()
    expect(authOutage).toBe(true)
  })

  it('flags an outage when getClaims rejects with a network failure', async () => {
    mockGetClaims.mockRejectedValue({ name: 'AuthRetryableFetchError', status: 0 })
    const { authOutage } = await updateSession(makeReq())
    expect(authOutage).toBe(true)
  })

  it('rethrows unexpected non-auth errors', async () => {
    mockGetClaims.mockRejectedValue(new TypeError('boom'))
    await expect(updateSession(makeReq())).rejects.toThrow('boom')
  })
})

// sessionLost: the offline guide route turns it into a 401 `session-lost` (no cookie change, and the phone's saved copy is
// never deleted by a 401; the phone runs its owner-aware check), so it must mean a server-CONFIRMED lost session and nothing
// weaker. Failure caught: a rate-limited refresh or a JWKS/gateway 4xx reported as a lost session, or a really revoked session
// answered 503 forever.
describe('updateSession sessionLost', () => {
  const withCookie = () => new NextRequest('http://localhost/api/offline/guard-guide', { headers: { cookie: 'sb-test-auth-token=stale' } })
  const fail = (error: unknown) => mockGetClaims.mockResolvedValue({ data: null, error })

  it.each([
    ['a 429 AuthApiError', { name: 'AuthApiError', status: 429, code: 'over_request_rate_limit' }],
    ['an AuthUnknownError with no status', { name: 'AuthUnknownError', message: 'Unexpected token <' }],
    ['a null answer with an auth cookie present', null],
    // auth-js rethrows a failed JWKS fetch as a code-less AuthApiError: nothing about the user's session
    ['a code-less 401 AuthApiError (JWKS / gateway)', { name: 'AuthApiError', status: 401 }],
    ['a code-less 403 AuthApiError (JWKS / gateway)', { name: 'AuthApiError', status: 403 }],
    ['a code-less 404 AuthApiError (JWKS / gateway)', { name: 'AuthApiError', status: 404 }],
  ])('%s is not a lost session and not an outage', async (_label, error) => {
    fail(error)
    const r = await updateSession(withCookie())
    expect(r.user).toBeNull()
    expect(r.sessionLost).toBe(false)
    expect(r.authOutage).toBe(false)
  })

  it.each([
    ['refresh_token_not_found', 400],
    ['refresh_token_already_used', 400],
    ['session_expired', 400],
    ['user_banned', 400],
    ['session_not_found', 403],
    ['bad_jwt', 401],
  ])('AuthApiError %s (%i) is a lost session', async (code, status) => {
    fail({ name: 'AuthApiError', status, code })
    expect((await updateSession(withCookie())).sessionLost).toBe(true)
  })

  it('AuthSessionMissingError is a lost session', async () => {
    fail({ name: 'AuthSessionMissingError', status: 400 })
    expect((await updateSession(withCookie())).sessionLost).toBe(true)
  })

  it('a request that never carried an auth cookie is signedOut, not a confirmed lost session, even when the client clears cookies while running', async () => {
    const req = new NextRequest('http://localhost/api/offline/guard-guide')
    mockGetClaims.mockImplementation(async () => {
      req.cookies.set('sb-test-auth-token', '')
      return { data: null, error: null }
    })
    const r = await updateSession(req)
    expect(r.signedOut).toBe(true)
    expect(r.sessionLost).toBe(false)
  })

  it('an auth cookie of another project does not count as this request carrying one (and a chunk of this one does)', async () => {
    fail({ name: 'AuthSessionMissingError', status: 400 })
    const other = new NextRequest('http://localhost/api/offline/guard-guide', { headers: { cookie: 'sb-other-auth-token=x; sb-test-auth-token-extra=x' } })
    const o = await updateSession(other)
    expect(o.signedOut).toBe(true)
    expect(o.sessionLost).toBe(false)
    const chunked = new NextRequest('http://localhost/api/offline/guard-guide', { headers: { cookie: 'sb-test-auth-token.0=x' } })
    const c = await updateSession(chunked)
    expect(c.signedOut).toBe(false)
    expect(c.sessionLost).toBe(true)
  })

  it('a cookie the client blanks while running does not turn a null answer into a lost session', async () => {
    const req = withCookie()
    mockGetClaims.mockImplementation(async () => {
      req.cookies.set('sb-test-auth-token', '')
      return { data: null, error: null }
    })
    expect((await updateSession(req)).sessionLost).toBe(false)
  })

  // The phone binds its sign-out latch to the rejected session (the cookie still names the owner), so the 401 must carry the
  // session_id of the request's OWN access token, read before the SDK rewrites cookies.
  it('a lost session reports the session_id claim of the request\'s own rejected access token (null when unreadable or not lost)', async () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const token = `${b64({ alg: 'ES256' })}.${b64({ sub: 'user-1', session_id: 'S', exp: 1 })}.sig`
    const session = b64({ user: { id: 'user-1' }, access_token: token, refresh_token: 'r', expires_at: 1 })
    const req = new NextRequest('http://localhost/api/offline/guard-guide', { headers: { cookie: `sb-test-auth-token=base64-${session}` } })
    fail({ name: 'AuthApiError', status: 400, code: 'refresh_token_not_found' })
    const r = await updateSession(req)
    expect(r.sessionLost).toBe(true)
    expect(r.lostSessionId).toBe('S')
    // an unreadable cookie value is lost but names no session; a non-lost answer carries none
    fail({ name: 'AuthApiError', status: 400, code: 'refresh_token_not_found' })
    expect((await updateSession(withCookie())).lostSessionId).toBeNull()
    fail({ name: 'AuthApiError', status: 429, code: 'over_request_rate_limit' })
    expect((await updateSession(new NextRequest('http://localhost/api/offline/guard-guide', { headers: { cookie: `sb-test-auth-token=base64-${session}` } }))).lostSessionId).toBeNull()
  })

  it('an outage and a valid claim are not lost sessions', async () => {
    mockGetClaims.mockResolvedValue({ data: null, error: { name: 'AuthRetryableFetchError', status: 0 } })
    expect((await updateSession(withCookie())).sessionLost).toBe(false)
    expect((await updateSession(withCookie())).signedOut).toBe(false)
    mockGetClaims.mockResolvedValue({ data: { claims: { sub: 'user-1', email: 'a@b.ph' } }, error: null })
    expect((await updateSession(new NextRequest('http://localhost/api/offline/guard-guide'))).sessionLost).toBe(false)
  })
})
