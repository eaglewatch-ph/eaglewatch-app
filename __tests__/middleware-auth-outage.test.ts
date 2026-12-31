import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const mockGate = vi.fn()
const mockGetClientIp = vi.fn()
const mockUpdateSession = vi.fn()

vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => mockGate(...a),
}))
vi.mock('@/lib/rate-limit/ip', () => ({
  getClientIp: (...a: unknown[]) => mockGetClientIp(...a),
}))
vi.mock('@/lib/supabase/middleware', () => ({
  updateSession: (...a: unknown[]) => mockUpdateSession(...a),
}))

import { middleware, config } from '@/middleware'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import { resetStagingMaintenanceCache } from '@/lib/staging/maintenance'
import { GUIDE_OFFLINE_ROUTE } from '@/lib/guard-guide/paths'

function makeReq(pathname: string, accept = 'text/html'): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    headers: { accept },
  })
}

beforeEach(() => {
  mockGate.mockReset()
  mockGetClientIp.mockReset().mockReturnValue(null)
  mockUpdateSession.mockReset().mockResolvedValue({
    supabaseResponse: NextResponse.next(),
    user: null,
    authOutage: false,
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            single: async () => ({ data: null }),
          }),
        }),
      }),
    },
  })
})

describe('middleware sessionless-path bypass', () => {
  it.each([
    '/auth/callback',
    '/monitoring/tunnel',
    '/notifications/unsubscribe?token=abc',
    '/api/cron/post-inspections-automation',
    '/client-portal/sign/xyz',
    '/uir/share/tok',
    '/ci/share/tok',
    '/inspection/share/tok',
    '/api/public/applicant-status',
    '/applicant-status',
  ])('never touches the auth path for %s', async (path) => {
    const res = await middleware(makeReq(path))
    expect(mockUpdateSession).not.toHaveBeenCalled()
    expect(res.status).toBe(200)
  })

  it('still verifies the session for /dashboard', async () => {
    await middleware(makeReq('/dashboard'))
    expect(mockUpdateSession).toHaveBeenCalledTimes(1)
  })
})

describe('middleware auth-outage fail-fast', () => {
  beforeEach(() => {
    mockUpdateSession.mockResolvedValue({
      supabaseResponse: NextResponse.next(),
      user: null,
      authOutage: true,
      supabase: {},
    })
  })

  it('returns a self-retrying 503 HTML page for browser requests', async () => {
    const res = await middleware(makeReq('/dashboard'))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('15')
    expect(res.headers.get('content-type')).toContain('text/html')
    const body = await res.text()
    expect(body).toContain('http-equiv="refresh"')
    expect(body).toContain('your session is safe')
  })

  it('returns 503 JSON for non-HTML requests (fetch / server actions)', async () => {
    const res = await middleware(makeReq('/dashboard', 'application/json'))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('15')
    const body = await res.json()
    expect(body.error).toMatch(/temporarily unavailable/i)
  })

  it('does NOT redirect to /login during an outage', async () => {
    const res = await middleware(makeReq('/dashboard'))
    expect(res.status).not.toBe(307)
    expect(res.headers.get('location')).toBeNull()
  })

  // Catches: the applicant's phone or the room screen showing the sign-in outage page, though neither signs in;
  // and a prefix match that would open a neighbouring path.
  it('lets /apply and the room screen through, but not /applyx', async () => {
    for (const path of ['/apply', '/apply/screen']) {
      expect((await middleware(makeReq(path))).status, path).toBe(200)
    }
    expect(mockUpdateSession).not.toHaveBeenCalled()
    expect((await middleware(makeReq('/applyx'))).status).toBe(503)
  })
})

describe('middleware signed-out behavior (unchanged)', () => {
  it('redirects a signed-out /dashboard request to /login', async () => {
    const res = await middleware(makeReq('/dashboard'))
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('http://localhost/login')
  })

  it('lets a signed-out user reach /login', async () => {
    const res = await middleware(makeReq('/login'))
    expect(res.status).toBe(200)
  })
})

describe('middleware signed-out server-action POST (#2034)', () => {
  function makeActionReq(pathname: string, method = 'POST'): NextRequest {
    return new NextRequest(`http://localhost${pathname}`, {
      method,
      headers: { accept: 'text/x-component', 'next-action': 'abc123', 'content-type': 'text/plain;charset=UTF-8' },
      ...(method === 'POST' ? { body: '[]' } : {}),
    })
  }

  it('answers a signed-out action POST with a 401 text/plain body, never a redirect (the form must stay mounted)', async () => {
    const res = await middleware(makeActionReq('/dashboard/reports/beyond-12-hours/new'))
    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toBe('text/plain') // the reducer compares with ===
    expect(res.headers.get('location')).toBeNull()
    expect(await res.text()).toBe(SIGNED_OUT_BODY)
  })

  it('carries the auth cookies updateSession set, like authRedirect', async () => {
    const supabaseResponse = NextResponse.next()
    supabaseResponse.cookies.set('sb-test-auth-token', 'cleared', { maxAge: 0 })
    mockUpdateSession.mockResolvedValue({ supabaseResponse, user: null, authOutage: false, supabase: {} })
    const res = await middleware(makeActionReq('/dashboard'))
    expect(res.status).toBe(401)
    expect(res.cookies.get('sb-test-auth-token')).toBeDefined()
  })

  it('keeps the 307 for a signed-out page GET, and for a POST that is not a server action', async () => {
    const get = await middleware(makeReq('/dashboard'))
    expect(get.status).toBe(307)
    expect(get.headers.get('location')).toBe('http://localhost/login')
    const post = await middleware(new NextRequest('http://localhost/dashboard', { method: 'POST', body: 'x' }))
    expect(post.status).toBe(307)
  })

  it('keeps the 307 for a next-action header on a GET', async () => {
    const res = await middleware(makeActionReq('/dashboard', 'GET'))
    expect(res.status).toBe(307)
  })

  it('lets a signed-out action POST to /login through (unchanged)', async () => {
    const res = await middleware(makeActionReq('/login'))
    expect(res.status).toBe(200)
  })

  it('does not answer a signed-in action POST with the signed-out 401', async () => {
    mockUpdateSession.mockResolvedValue({
      supabaseResponse: NextResponse.next(),
      user: { id: 'u1' },
      authOutage: false,
      supabase: {
        from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: ['guard'], profile_form_submitted_at: 'x', last_accessibility_at: new Date().toISOString() } }) }) }) }),
        rpc: async () => ({ data: null }),
      },
    })
    const res = await middleware(makeActionReq('/dashboard/reports/beyond-12-hours/new'))
    expect(res.status).not.toBe(401)
  })
})

// The offline guide route's denial contract (#2428). A CONFIRMED lost session is a 401 `session-lost`, a request with no auth
// cookie a 401 `signed-out`; NEITHER sets a cookie or deletes the saved copy (the phone runs its owner-aware check).
// Anything inconclusive is the 503 + Retry-After and the phone keeps its copy.
describe('middleware /api/offline/guard-guide contract', () => {
  const ROUTE = '/api/offline/guard-guide'
  const profilesQuery = vi.fn()
  const signedOut = (over: Record<string, unknown>) => {
    const supabaseResponse = NextResponse.next()
    supabaseResponse.cookies.set('sb-test-auth-token', '', { maxAge: 0, path: '/' })
    mockUpdateSession.mockResolvedValue({ supabaseResponse, user: null, authOutage: false, sessionLost: false, supabase: {}, ...over })
  }

  it('a confirmed lost session is a 401 session-lost JSON (not a redirect) with NO Set-Cookie, even when the SDK queued the auth-cookie deletion', async () => {
    signedOut({ sessionLost: true, lostSessionId: 'S' })
    const res = await middleware(makeReq(ROUTE, 'application/json'))
    expect(res.status).toBe(401)
    expect(res.headers.get('location')).toBeNull()
    expect(await res.json()).toEqual({ error: 'session-lost', sessionId: 'S' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toBe('Cookie')
  })

  it.each([
    ['no session claim but cookies present (sessionLost false)', { sessionLost: false }],
    ['an auth outage / 429 / no-status error (authOutage)', { authOutage: true }],
    ['sessionLost absent from the result', { sessionLost: undefined }],
    ['a confirmed lost session whose rejected token names no session (an id-less 401 could latch a newer sign-in)', { sessionLost: true, lostSessionId: null }],
  ])('%s is a 503 JSON with Retry-After, never a 401 or a redirect', async (_label, over) => {
    signedOut(over)
    const res = await middleware(makeReq(ROUTE, 'application/json'))
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('15')
    expect(res.headers.get('location')).toBeNull()
    // per-user route: neither 503 path may be cached by a shared cache
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toBe('Cookie')
  })

  it('a request with no auth cookie of this project is a 401 signed-out JSON with no cookie changes (another tab may be mid cookie-rewrite)', async () => {
    signedOut({ signedOut: true })
    const res = await middleware(makeReq(ROUTE, 'application/json'))
    expect(res.status).toBe(401)
    expect(res.headers.get('location')).toBeNull()
    expect(await res.json()).toEqual({ error: 'signed-out' })
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toBe('Cookie')
  })

  it('a signed-in request passes through without the page-only profiles read', async () => {
    mockUpdateSession.mockResolvedValue({
      supabaseResponse: NextResponse.next(),
      user: { id: 'u1' },
      authOutage: false,
      sessionLost: false,
      supabase: { from: (...a: unknown[]) => { profilesQuery(...a); return {} } },
    })
    const res = await middleware(makeReq(ROUTE, 'application/json'))
    expect(res.status).toBe(200)
    expect(profilesQuery).not.toHaveBeenCalled()
  })

  it('every other signed-out path keeps its redirect (the contract is for this route only)', async () => {
    signedOut({ sessionLost: true })
    const res = await middleware(makeReq('/api/offline/identity', 'application/json'))
    expect(res.status).toBe(307)
  })
})

// Stored photos and videos (app/media). Signed out, an image must get a bare 401 and a clicked link must survive sign-in.
describe('middleware /media', () => {
  const PHOTO = '/media/photos/uir/u1/a.jpg'
  const session = (user: { id: string } | null, extra: Record<string, unknown> = {}) => {
    const supabaseResponse = NextResponse.next()
    supabaseResponse.cookies.set('sb-test-auth-token', '', { maxAge: 0, path: '/' })
    mockUpdateSession.mockResolvedValue({ supabaseResponse, user, authOutage: false, supabase: {}, ...extra })
  }
  const req = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new NextRequest(`http://localhost${path}`, { method, headers })
  const navigation = { accept: 'text/html', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }
  const image = { accept: 'image/*', 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' }

  // Failure caught: the image exemption keeps /media/*.jpg away from the middleware, so the session is never refreshed there and
  // staging serves it to anyone.
  it('runs for image-named media paths, and still not for other images', () => {
    const first = new RegExp(`^${config.matcher[0] as string}$`)
    for (const path of [PHOTO, '/media/photos/a/b.jpg.thumb.jpg', '/media/videos/a/b.mp4']) expect([path, first.test(path)]).toEqual([path, true])
    expect(first.test('/logo.png')).toBe(false)
  })

  // Failure caught: a late background request expires the cookie of the next person signed in on a shared phone, or an image
  // is answered with the sign-in page.
  it.each([['an image', image, 'GET'], ['a fetch', { accept: '*/*' }, 'GET'], ['a server-action POST', { 'next-action': 'abc' }, 'POST'],
    ['a form POST that looks like a navigation', navigation, 'POST']])('signed out, %s is a fresh 401 with no cookie', async (_label, headers, method) => {
    session(null)
    const res = await middleware(req(PHOTO, headers as Record<string, string>, method))
    expect(res.status).toBe(401)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })

  it('signed out, an opened link goes to sign-in and back through /dashboard/photo', async () => {
    session(null)
    const res = await middleware(req(PHOTO, navigation))
    expect(res.status).toBe(307)
    const location = new URL(res.headers.get('location')!)
    expect(location.pathname).toBe('/login')
    expect(location.searchParams.get('next')).toBe(`/dashboard/photo?src=${encodeURIComponent(PHOTO)}`)
  })

  it('a signed-in request passes through without the page-only profiles read', async () => {
    const profiles = vi.fn()
    session({ id: 'u1' }, { supabase: { from: (...a: unknown[]) => { profiles(...a); return {} } } })
    const res = await middleware(req(PHOTO, image))
    expect(res.status).toBe(200)
    expect(profiles).not.toHaveBeenCalled()
  })

  it('staging: an anonymous image is a 401 with no cookie, an anonymous link goes to sign-in', async () => {
    // Catches: the staging gate redirecting an <img> to /login and carrying the dead session's cookie deletions with it.
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('VERCEL_TARGET_ENV', 'staging')
    vi.stubEnv('STAGING_SUPABASE_REF', 'staging-ref-example')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://staging-ref-example.supabase.co')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.example.test')
    vi.stubEnv('APP_URL', 'https://staging.example.test')
    vi.stubEnv('STAGING_ALLOWED_EMAILS', 'person@example.test')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-service-key')
    resetStagingMaintenanceCache()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('false', { status: 200 })))
    try {
      session(null)
      const anon = await middleware(req(PHOTO, image))
      expect(anon.status).toBe(401)
      expect(anon.headers.get('set-cookie')).toBeNull()
      const link = await middleware(req(PHOTO, navigation))
      expect(new URL(link.headers.get('location')!).searchParams.get('next')).toBe(`/dashboard/photo?src=${encodeURIComponent(PHOTO)}`)
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  })

  it('an auth outage is the existing 503, never a redirect', async () => {
    session(null, { authOutage: true })
    const res = await middleware(req(PHOTO, image))
    expect(res.status).toBe(503)
    expect(res.headers.get('location')).toBeNull()
  })
})

// The staging gate (lib/staging; Rev 4). Synthetic values only. Every case names the failure it catches.
describe('middleware staging gate', () => {
  const fetchMock = vi.fn()
  const session = (user: { id: string; email: string | null } | null, extra: Record<string, unknown> = {}) => ({
    supabaseResponse: NextResponse.next(), user, authOutage: false, sessionLost: false, signedOut: !user, lostSessionId: null,
    supabase: { from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: null }) }) }) }) },
    ...extra,
  })
  const LISTED = { id: 'u1', email: 'person@example.test' }
  const rewriteTarget = (res: NextResponse) => res.headers.get('x-middleware-rewrite')
  const actionReq = (pathname: string) => new NextRequest(`http://localhost${pathname}`, {
    method: 'POST', body: '[]', headers: { accept: 'text/x-component', 'next-action': 'abc123' },
  })

  beforeEach(() => {
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('VERCEL_TARGET_ENV', 'staging')
    vi.stubEnv('STAGING_SUPABASE_REF', 'staging-ref-example')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://staging-ref-example.supabase.co')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.example.test')
    vi.stubEnv('APP_URL', 'https://staging.example.test')
    vi.stubEnv('STAGING_ALLOWED_EMAILS', 'person@example.test')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-service-key')
    resetStagingMaintenanceCache()
    fetchMock.mockReset().mockImplementation(async () => new Response('false', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    mockUpdateSession.mockResolvedValue(session(null))
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('RF3: an anonymous request to a path that is sessionless on live (client portal, share link) is redirected to /login, not served', async () => {
    // Catches: anonymous access to token-gated data routes on a copy of live data.
    for (const path of ['/client-portal/dmc/abc', '/ci/share/x', '/applicant-status', '/apply', '/apply/screen', '/notifications/unsubscribe?token=a']) {
      const res = await middleware(makeReq(path))
      expect(res.status, path).toBe(307)
      expect(res.headers.get('location'), path).toBe('http://localhost/login')
    }
  })

  it('RF3: an anonymous POST to /api/public/* or a cron route is a terminal 401, never a redirect or a 200', async () => {
    for (const path of ['/api/public/applicant-status', '/api/cron/post-inspections-automation']) {
      const res = await middleware(new NextRequest(`http://localhost${path}`, { method: 'POST', body: '{}' }))
      expect(res.status, path).toBe(401)
      expect(res.headers.get('location')).toBeNull()
    }
    const action = await middleware(actionReq('/client-portal/dmc/abc'))
    expect(action.status).toBe(401)
    expect(action.headers.get('content-type')).toBe('text/plain')
  })

  it('an anonymous GET of /dashboard keeps its ?next= round trip', async () => {
    const res = await middleware(makeReq('/dashboard/reports?x=1'))
    expect(res.headers.get('location')).toBe('http://localhost/login?next=%2Fdashboard%2Freports%3Fx%3D1')
  })

  it('/auth/training-invite and /auth/training-code are gated like any other page; only /auth/callback is exempt', async () => {
    // Catches: the old `/auth/*` exemption letting anonymous visitors reach the training invite/code flows on staging.
    for (const path of ['/auth/training-invite', '/auth/training-code', '/auth/other']) {
      const res = await middleware(makeReq(path))
      expect(res.status, path).toBe(307)
      expect(res.headers.get('location'), path).toBe('http://localhost/login')
    }
    for (const path of ['/auth/callback', '/login', '/staging-denied']) {
      const res = await middleware(makeReq(path))
      expect(res.status, path).toBe(200)
      expect(rewriteTarget(res), path).toBeNull()
    }
  })

  it('a listed user passes, and updateSession runs ONCE (its response is reused, so refreshed cookies are kept)', async () => {
    mockUpdateSession.mockResolvedValue(session(LISTED))
    const sessionless = await middleware(makeReq('/client-portal/dmc/abc'))
    expect(sessionless.status).toBe(200)
    expect(mockUpdateSession).toHaveBeenCalledTimes(1)
    mockUpdateSession.mockClear()
    await middleware(makeReq('/dashboard'))
    expect(mockUpdateSession).toHaveBeenCalledTimes(1)
  })

  it('a signed-in user who is not on the list is redirected to /staging-denied (terminal 403 for server actions and non-GET API calls)', async () => {
    // Catches: a stranger with a Google account reading a copy of live data.
    mockUpdateSession.mockResolvedValue(session({ id: 'u2', email: 'stranger@example.test' }))
    const page = await middleware(makeReq('/dashboard'))
    expect(page.status).toBe(307)
    expect(page.headers.get('location')).toBe('http://localhost/staging-denied')
    const noEmail = (mockUpdateSession.mockResolvedValue(session({ id: 'u3', email: null })), await middleware(makeReq('/dashboard')))
    expect(noEmail.headers.get('location')).toBe('http://localhost/staging-denied')
    const action = await middleware(actionReq('/dashboard/x'))
    expect(action.status).toBe(403)
    expect(rewriteTarget(action)).toBeNull()
    const api = await middleware(new NextRequest('http://localhost/api/public/x', { method: 'DELETE' }))
    expect(api.status).toBe(403)
  })

  it('R1-B1: a denied signed-in user\'s session is revoked and its auth cookies cleared; an allowed user\'s is not', async () => {
    // Catches: a user removed from the allowlist keeping a live session and reading the staging database from the browser.
    const signOut = vi.fn(async () => ({ error: null }))
    const withAuth = (user: { id: string; email: string | null }) => session(user, { supabase: { ...session(user).supabase, auth: { signOut } } })
    const cookieReq = (pathname: string) => new NextRequest(`http://localhost${pathname}`, {
      headers: { accept: 'text/html', cookie: 'sb-ref-auth-token.0=a; sb-ref-auth-token.1=b; other=keep' },
    })
    mockUpdateSession.mockResolvedValue(withAuth({ id: 'u2', email: 'stranger@example.test' }))
    const page = await middleware(cookieReq('/dashboard'))
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(page.status).toBe(307)
    expect(page.cookies.get('sb-ref-auth-token.0')?.value).toBe('')
    expect(page.cookies.get('sb-ref-auth-token.1')?.value).toBe('')
    expect(page.cookies.get('other')).toBeUndefined()
    // a failing revoke still denies
    signOut.mockRejectedValueOnce(new Error('auth down'))
    const failed = await middleware(cookieReq('/dashboard'))
    expect(failed.status).toBe(307)
    expect(failed.cookies.get('sb-ref-auth-token.0')?.value).toBe('')
    // allowed: untouched
    signOut.mockClear()
    mockUpdateSession.mockResolvedValue(withAuth(LISTED))
    const ok = await middleware(cookieReq('/client-portal/dmc/abc'))
    expect(ok.status).toBe(200)
    expect(signOut).not.toHaveBeenCalled()
    expect(ok.cookies.get('sb-ref-auth-token.0')).toBeUndefined()
  })

  it('R1-B8: a server-action POST is never exempt on /staging-denied or /login: anonymous 401, unlisted 403, listed passes', async () => {
    // Catches: an anonymous or unlisted caller running any server action (e.g. the client-portal signDmc id) by POSTing it with a
    // Next-Action header to an exempt path (an action id is not bound to the page it is posted to). Replaces the old R1-B8 test,
    // which asserted the opposite (the Sign out action passing from /staging-denied); the denied page now has no action.
    const signOut = vi.fn(async () => ({ error: null }))
    const withAuth = (user: { id: string; email: string | null }) => session(user, { supabase: { ...session(user).supabase, auth: { signOut } } })
    for (const path of ['/staging-denied', '/login', '/auth/callback', '/monitoring/tunnel']) {
      mockUpdateSession.mockResolvedValue(session(null))
      const anon = await middleware(actionReq(path))
      expect(anon.status, `anonymous ${path}`).toBe(401)
      expect(anon.headers.get('content-type')).toBe('text/plain')
    }
    const cookieAction = (pathname: string) => new NextRequest(`http://localhost${pathname}`, {
      method: 'POST', body: '[]', headers: { accept: 'text/x-component', 'next-action': 'abc123', cookie: 'sb-ref-auth-token.0=a' },
    })
    mockUpdateSession.mockResolvedValue(withAuth({ id: 'u2', email: 'stranger@example.test' }))
    const denied = await middleware(cookieAction('/staging-denied'))
    expect(denied.status).toBe(403)
    expect(rewriteTarget(denied)).toBeNull()
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(denied.cookies.get('sb-ref-auth-token.0')?.value).toBe('')
    expect((await middleware(actionReq('/login'))).status).toBe(403)
    mockUpdateSession.mockResolvedValue(withAuth(LISTED))
    // Passes the gate: neither the gate's 401/403. (/login then answers a signed-in person exactly as on live: the existing bounce to the app.)
    expect((await middleware(actionReq('/staging-denied'))).status).toBe(200)
    const listedLogin = await middleware(actionReq('/login'))
    expect([401, 403]).not.toContain(listedLogin.status)
    expect(rewriteTarget(listedLogin)).toBeNull()
  })

  it('R1-B8: a config problem or maintenance answers an action POST to /staging-denied and /login with the terminal 403', async () => {
    // Catches: the denied page's exemption letting an action through while the staging deploy is switched off or refreshing.
    mockUpdateSession.mockResolvedValue(session(LISTED))
    fetchMock.mockImplementation(async () => new Response('true', { status: 200 }))
    for (const path of ['/staging-denied', '/login']) expect((await middleware(actionReq(path))).status, `maintenance ${path}`).toBe(403)
    fetchMock.mockImplementation(async () => new Response('false', { status: 200 }))
    resetStagingMaintenanceCache()
    vi.stubEnv('APP_URL', '')
    for (const path of ['/staging-denied', '/login']) expect((await middleware(actionReq(path))).status, `config ${path}`).toBe(403)
  })

  it('R1-B8: the exemptions still hold for non-action requests (GET /login, /staging-denied, /auth/callback)', async () => {
    // Catches: the fix over-reaching and locking signed-out people out of the sign-in page.
    for (const path of ['/login', '/staging-denied', '/auth/callback']) {
      const res = await middleware(makeReq(path))
      expect(res.status, path).toBe(200)
      expect(rewriteTarget(res), path).toBeNull()
    }
  })

  it('R1-B9: an allowlist denial answers the offline guide route with the terminal 403; maintenance and a config problem stay non-terminal', async () => {
    // Catches: a 200 notice page keeping an unlisted user's saved guard guide on the phone (a 403 deletes it, a 200 does not).
    mockUpdateSession.mockResolvedValue(session({ id: 'u2', email: 'stranger@example.test' }))
    const denied = await middleware(makeReq(GUIDE_OFFLINE_ROUTE))
    expect(denied.status).toBe(403)
    expect(denied.headers.get('content-type')).toBe('text/plain')
    fetchMock.mockImplementation(async () => new Response('true', { status: 200 }))
    resetStagingMaintenanceCache()
    expect(rewriteTarget(await middleware(makeReq(GUIDE_OFFLINE_ROUTE)))).toContain('r=maintenance')
    fetchMock.mockImplementation(async () => new Response('false', { status: 200 }))
    resetStagingMaintenanceCache()
    vi.stubEnv('APP_URL', '')
    expect(rewriteTarget(await middleware(makeReq(GUIDE_OFFLINE_ROUTE)))).toContain('r=app_url_missing')
  })

  it('R1-B2: a server-action POST on an image-suffixed dynamic URL reaches the gate on staging, and is untouched off staging', async () => {
    // Catches: the matcher's image exemption leaving /client-portal/dmc/x.png actions outside the staging allowlist.
    expect(config.matcher).toContainEqual({ source: '/:path*', has: [{ type: 'header', key: 'next-action' }] })
    const anon = await middleware(actionReq('/client-portal/dmc/x.png'))
    expect(anon.status).toBe(401)
    expect(mockUpdateSession).toHaveBeenCalledTimes(1)
    mockUpdateSession.mockClear()
    vi.unstubAllEnvs()
    const live = await middleware(actionReq('/client-portal/dmc/x.png'))
    expect(live.status).toBe(200)
    expect(mockUpdateSession).not.toHaveBeenCalled()
    expect(mockGate).not.toHaveBeenCalled()
  })

  it('R2-B1: a no-JS form POST (multipart/urlencoded, no next-action header) is never exempt on /staging-denied or /login and reaches the gate on an image-suffixed URL', async () => {
    // Catches: Next running a server action from a plain multipart form POST (no header) while the gate waves it through an
    // exempt path, or while the matcher skips middleware entirely on /client-portal/dmc/x.png.
    const formReq = (pathname: string, type: string) => new NextRequest(`http://localhost${pathname}`, {
      method: 'POST', body: 'a=1', headers: { 'content-type': type },
    })
    for (const type of ['multipart/form-data; boundary=x', 'application/x-www-form-urlencoded']) {
      for (const path of ['/staging-denied', '/login', '/auth/callback', '/client-portal/dmc/x.png']) {
        const anon = await middleware(formReq(path, type))
        expect(anon.status, `${type} ${path}`).toBe(401)
        expect(anon.headers.get('content-type')).toBe('text/plain')
      }
    }
    // Any other method on an exempt page takes the full decision too (a PUT is no longer waved through).
    mockUpdateSession.mockResolvedValue(session(null))
    expect((await middleware(new NextRequest('http://localhost/login', { method: 'PUT', body: 'a' }))).status).toBe(401)
    expect(config.matcher).toContainEqual({ source: '/:path*', has: [{ type: 'header', key: 'content-type', value: 'multipart/form-data.*' }] })
    expect(config.matcher).toContainEqual({ source: '/:path*', has: [{ type: 'header', key: 'content-type', value: 'application/x-www-form-urlencoded.*' }] })
    // Off staging such a request on an image-suffixed path is returned at once, untouched.
    mockUpdateSession.mockClear()
    vi.unstubAllEnvs()
    const live = await middleware(formReq('/client-portal/dmc/x.png', 'multipart/form-data; boundary=x'))
    expect(live.status).toBe(200)
    expect(mockUpdateSession).not.toHaveBeenCalled()
    expect(mockGate).not.toHaveBeenCalled()
  })

  it('R3-B1: under staging a non-GET/HEAD request to a page is a terminal 401 (anonymous) or 403 (denied, revoked, cookies cleared), never a 307 that keeps its method and loops', async () => {
    // Catches: a signed-out PUT or JSON POST to /login redirected to /login (and a denied one to /staging-denied), which a client follows with the same method until it gives up.
    const jsonPost = (pathname: string, method = 'POST') => new NextRequest(`http://localhost${pathname}`, {
      method, body: '{}', headers: { 'content-type': 'application/json', cookie: 'sb-ref-auth-token.0=a' },
    })
    mockUpdateSession.mockResolvedValue(session(null))
    for (const [method, path] of [['PUT', '/login'], ['POST', '/login'], ['POST', '/dashboard'], ['DELETE', '/staging-denied']] as const) {
      const anon = await middleware(jsonPost(path, method))
      expect(anon.status, `anonymous ${method} ${path}`).toBe(401)
      expect(anon.headers.get('location'), `anonymous ${method} ${path}`).toBeNull()
    }
    const signOut = vi.fn(async () => ({ error: null }))
    mockUpdateSession.mockResolvedValue(session({ id: 'u2', email: 'stranger@example.test' }, { supabase: { auth: { signOut } } }))
    const denied = await middleware(jsonPost('/dashboard'))
    expect(denied.status).toBe(403)
    expect(denied.headers.get('location')).toBeNull()
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(denied.cookies.get('sb-ref-auth-token.0')?.value).toBe('')
    // GET keeps the page redirect.
    expect((await middleware(makeReq('/dashboard'))).status).toBe(307)
  })

  it('R5-B1: under staging /monitoring is not exempt: anonymous requests take the full decision, an allowlisted session\'s tunnel POST passes, off staging it stays sessionless', async () => {
    // Catches: an anonymous GET/HEAD or JSON/text POST to the Sentry tunnel skipping the staging allowlist. Rewrites the R3-F1 test,
    // which asserted the opposite (the tunnel POST exempt on staging); the exemption is removed instead of narrowed again.
    const post = (url: string, type: string) => new NextRequest(`http://localhost${url}`, { method: 'POST', body: 'a=1', headers: { 'content-type': type } })
    mockUpdateSession.mockResolvedValue(session(null))
    for (const path of ['/monitoring?o=1&p=2', '/monitoring', '/monitoring/x']) {
      for (const type of ['text/plain;charset=UTF-8', 'application/json', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded']) {
        expect((await middleware(post(path, type))).status, `anonymous ${type} ${path}`).toBe(401)
      }
    }
    for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const res = await middleware(new NextRequest('http://localhost/monitoring?o=1&p=2', { method, body: method === 'OPTIONS' ? undefined : '{}' }))
      expect(res.status, method).toBe(401)
    }
    for (const method of ['GET', 'HEAD']) {
      const res = await middleware(new NextRequest('http://localhost/monitoring?o=1&p=2', { method, headers: { accept: 'text/html' } }))
      expect(res.status, method).toBe(307)
      expect(res.headers.get('location'), method).toContain('/login')
    }
    // An allowlisted session's tunnel POST passes (the browser sends its same-origin cookies with Sentry's fetch/beacon).
    mockUpdateSession.mockResolvedValue(session(LISTED))
    expect((await middleware(post('/monitoring?o=1&p=2', 'text/plain;charset=UTF-8'))).status).toBe(200)
    // Off staging nothing changes: the tunnel POST is sessionless and untouched.
    mockUpdateSession.mockClear()
    vi.unstubAllEnvs()
    expect((await middleware(post('/monitoring?o=1&p=2', 'text/plain;charset=UTF-8'))).status).toBe(200)
    expect(mockUpdateSession).not.toHaveBeenCalled()
  })

  it('R2-B3: the offline guide 403 on an allowlist denial carries no Set-Cookie (a late answer must not overwrite another account\'s cookies) and is never cached', async () => {
    // Catches: a delayed guide 403 replaying the revoked account's refreshed cookies over a newly signed-in account on a shared phone.
    const refreshed = NextResponse.next()
    refreshed.cookies.set('sb-ref-auth-token.0', 'refreshed-for-revoked-account', { path: '/' })
    mockUpdateSession.mockResolvedValue(session({ id: 'u2', email: 'stranger@example.test' }, {
      supabaseResponse: refreshed, supabase: { auth: { signOut: vi.fn(async () => ({ error: null })) } },
    }))
    const denied = await middleware(makeReq(GUIDE_OFFLINE_ROUTE))
    expect(denied.status).toBe(403)
    expect(denied.headers.get('set-cookie')).toBeNull()
    expect(denied.headers.get('cache-control')).toBe('private, no-store')
    expect(denied.headers.get('vary')).toBe('Cookie')
  })

  it('R1-B6: a request the staging gate turns away never reaches the database-backed rate limiter', async () => {
    // Catches: a rate-limit row being written (consume_rate_limit RPC) while maintenance is on or the config is crossed.
    vi.stubEnv('NODE_ENV', 'production')
    mockGetClientIp.mockReturnValue('203.0.113.7')
    fetchMock.mockImplementation(async () => new Response('true', { status: 200 }))
    mockUpdateSession.mockResolvedValue(session(LISTED))
    for (const path of ['/auth/callback', '/client-portal/x', '/uir/share/x']) {
      await middleware(makeReq(path))
    }
    expect(mockGate).not.toHaveBeenCalled()
  })

  it('/staging-denied itself is never rewritten (no loop), even with a config problem or maintenance on', async () => {
    mockUpdateSession.mockResolvedValue(session({ id: 'u2', email: 'stranger@example.test' }))
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    fetchMock.mockImplementation(async () => new Response('true', { status: 200 }))
    const res = await middleware(makeReq('/staging-denied'))
    expect(res.status).toBe(200)
    expect(rewriteTarget(res)).toBeNull()
  })

  it('a config problem rewrites every path, even for a listed user and even /login, and shows the constant code', async () => {
    // Catches: a staging deploy given the wrong URL/keys still serving people.
    mockUpdateSession.mockResolvedValue(session(LISTED))
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    for (const path of ['/dashboard', '/login', '/auth/callback']) {
      const res = await middleware(makeReq(path))
      expect(rewriteTarget(res), path).toContain('/staging-denied?r=app_url_missing')
    }
    expect((await middleware(actionReq('/dashboard'))).status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('flag_mismatch (only one of the two staging signals) is a config problem', async () => {
    vi.stubEnv('VERCEL_TARGET_ENV', 'production')
    const res = await middleware(makeReq('/dashboard'))
    expect(rewriteTarget(res)).toContain('/staging-denied?r=flag_mismatch')
  })

  it('maintenance ON rewrites gated AND exempt paths (/login, /auth/callback) to the refresh notice; actions get a terminal 403', async () => {
    // Catches: someone signing in, or an OAuth callback landing, while the database is half restored.
    fetchMock.mockImplementation(async () => new Response('true', { status: 200 }))
    mockUpdateSession.mockResolvedValue(session(LISTED))
    for (const path of ['/dashboard', '/login', '/auth/callback', '/client-portal/x']) {
      const res = await middleware(makeReq(path))
      expect(rewriteTarget(res), path).toContain('/staging-denied?r=maintenance')
    }
    expect((await middleware(actionReq('/dashboard'))).status).toBe(403)
  })

  it('maintenance read error (fail closed) behaves as ON; maintenance OFF lets /login through', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    expect(rewriteTarget(await middleware(makeReq('/login')))).toContain('r=maintenance')
    resetStagingMaintenanceCache()
    fetchMock.mockImplementation(async () => new Response('false', { status: 200 }))
    const res = await middleware(makeReq('/login'))
    expect(res.status).toBe(200)
    expect(rewriteTarget(res)).toBeNull()
  })

  it('an auth outage under staging is the existing 503, never "allowed"', async () => {
    mockUpdateSession.mockResolvedValue(session(null, { authOutage: true }))
    const res = await middleware(makeReq('/client-portal/dmc/abc'))
    expect(res.status).toBe(503)
  })
})
