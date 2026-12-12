import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

// #2034 R6-B1 / R6-F1: a server action keeps a revoked session's cookie (it must not delete it, or the reply re-renders into a
// redirect), and that cookie's JWT is still locally valid, so /login would redirect the user straight back into the app and
// they could never sign in again. The /login branch therefore asks the auth service ONCE whether the session is really alive.

const mockGate = vi.fn()
const mockGetClientIp = vi.fn()
const mockUpdateSession = vi.fn()
const mockGetUser = vi.fn()

vi.mock('@/lib/rate-limit/wrap', () => ({ gate: (...a: unknown[]) => mockGate(...a) }))
vi.mock('@/lib/rate-limit/ip', () => ({ getClientIp: (...a: unknown[]) => mockGetClientIp(...a) }))
vi.mock('@/lib/supabase/middleware', () => ({ updateSession: (...a: unknown[]) => mockUpdateSession(...a) }))

import { middleware } from '@/middleware'

const AUTH_COOKIES = { 'sb-127-auth-token.0': 'chunk-a', 'sb-127-auth-token.1': 'chunk-b', 'eaglewatch_other': 'keep' }

function makeReq(pathname: string, init?: { method?: string; headers?: Record<string, string> }): NextRequest {
  const cookie = Object.entries(AUTH_COOKIES).map(([k, v]) => `${k}=${v}`).join('; ')
  return new NextRequest(`http://localhost${pathname}`, {
    method: init?.method,
    headers: { accept: 'text/html', cookie, ...init?.headers },
  })
}

function signedIn(profileStatus = 'active', lastAccessibilityAt: string | null = new Date().toISOString()) {
  const supabaseResponse = NextResponse.next()
  mockUpdateSession.mockResolvedValue({
    supabaseResponse,
    user: { id: 'user-1' },
    authOutage: false,
    supabase: {
      auth: { getUser: (...a: unknown[]) => mockGetUser(...a) },
      from: () => ({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                status: profileStatus,
                roles: ['guard'],
                profile_form_submitted_at: '2026-01-01T00:00:00Z',
                last_accessibility_at: lastAccessibilityAt,
              },
            }),
          }),
        }),
      }),
      rpc: async () => ({ data: null }),
    },
  })
}

beforeEach(() => {
  mockGate.mockReset()
  mockGetClientIp.mockReset().mockReturnValue(null)
  mockUpdateSession.mockReset()
  mockGetUser.mockReset()
})

describe('/login with a locally valid JWT does one live session check', () => {
  it('a revoked session: the auth cookies are cleared and the login page renders (no redirect)', async () => {
    signedIn()
    mockGetUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthApiError', status: 403, code: 'session_not_found', message: 'Session from session_id claim in JWT does not exist' } })
    const res = await middleware(makeReq('/login'))

    expect(mockGetUser).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(200)
    expect(res.headers.get('location')).toBeNull()
    for (const name of ['sb-127-auth-token.0', 'sb-127-auth-token.1']) {
      const c = res.cookies.get(name)
      expect(c?.value).toBe('')
      expect(res.headers.get('set-cookie')).toContain(`${name}=;`)
    }
    expect(res.cookies.get('eaglewatch_other')).toBeUndefined()
    // The page rendered by THIS request must not see the dead session either (LoginPage's own getAuthUser redirect).
    expect(res.headers.get('x-middleware-request-cookie') ?? '').not.toContain('sb-127-auth-token')
    expect(res.headers.get('x-middleware-request-cookie') ?? '').toContain('eaglewatch_other=keep')
  })

  it('a live session: still redirected away from /login', async () => {
    signedIn()
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
    const res = await middleware(makeReq('/login'))

    expect(mockGetUser).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(307)
    expect(new URL(res.headers.get('location')!).pathname).toBe('/dashboard')
    expect(res.headers.get('set-cookie') ?? '').not.toContain('sb-127-auth-token')
  })

  it('a live session with ?next= goes to that page, not /dashboard', async () => {
    // Catches (#3368): a signed-in person opening /login?next=... being dropped on the dashboard root.
    signedIn()
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
    const res = await middleware(makeReq('/login?next=%2Fdashboard%2Freports%3Fx%3D1'))
    expect(res.headers.get('location')).toBe('http://localhost/dashboard/reports?x=1')
    const bad = await middleware(makeReq('/login?next=%2F%2Fevil.example'))
    expect(new URL(bad.headers.get('location')!).pathname).toBe('/dashboard')
  })

  it('a live session that still owes the accessibility report goes to the form with ?next=, not straight to the page', async () => {
    // Catches (#3368 R1-B1): ?next= short-circuiting the report check, so a person who owes it reaches the page without filing.
    signedIn('active', null)
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
    const res = await middleware(makeReq('/login?next=%2Fdashboard%2Freports%3Fx%3D1'))
    expect(res.headers.get('location')).toBe('http://localhost/accessibility/new?next=%2Fdashboard%2Freports%3Fx%3D1')
    const bare = await middleware(makeReq('/login'))
    expect(bare.headers.get('location')).toBe('http://localhost/accessibility/new')
  })

  it('the auth service being down is not a dead session: keep the redirect, clear nothing', async () => {
    signedIn()
    mockGetUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' } })
    const res = await middleware(makeReq('/login'))

    expect(res.status).toBe(307)
    expect(res.headers.get('set-cookie') ?? '').not.toContain('sb-127-auth-token')
  })

  it('other pages do not pay for the live check', async () => {
    signedIn()
    await middleware(makeReq('/dashboard'))
    await middleware(makeReq('/pending'))
    expect(mockGetUser).not.toHaveBeenCalled()
  })
})

describe('an anonymous production visitor keeps the page their link pointed to', () => {
  // Catches (#3368): the bare /login redirect throwing the return path away, so Google sign-in always ended on /dashboard.
  function anonymous() {
    mockUpdateSession.mockResolvedValue({ supabaseResponse: NextResponse.next(), user: null, authOutage: false, supabase: {} })
  }
  it('redirects a deep link to /login with ?next=', async () => {
    anonymous()
    const res = await middleware(makeReq('/dashboard/reports?x=1'))
    expect(res.headers.get('location')).toBe('http://localhost/login?next=%2Fdashboard%2Freports%3Fx%3D1')
  })
  it('adds no ?next= for the dashboard root or a non-dashboard page', async () => {
    anonymous()
    for (const p of ['/dashboard', '/profile-setup']) {
      const res = await middleware(makeReq(p))
      expect(res.headers.get('location'), p).toBe('http://localhost/login')
    }
  })
})
