import { describe, it, expect, vi, beforeEach } from 'vitest'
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

import { middleware } from '@/middleware'
import { PROFILE_COOKIE_NAME, signProfileCookie } from '@/lib/auth/profile-cookie'

function makeReq(pathname: string): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    headers: { accept: 'text/html' },
  })
}

/** Sign in as an active non-admin guard with the given accessibility state.
 *  `refreshedCookie` stands in for a token Supabase refreshed during
 *  updateSession — it must survive whatever response the gate returns. */
function signedInAs(opts: {
  lastAccessibilityAt: string | null
  roles?: string[]
  refreshedCookie?: boolean
  status?: string
  /** Row returned by the `training_gate_inputs` RPC. */
  gateRow?: Record<string, unknown> | null
}) {
  const supabaseResponse = NextResponse.next()
  if (opts.refreshedCookie) supabaseResponse.cookies.set('sb-access-token', 'refreshed')

  mockUpdateSession.mockResolvedValue({
    supabaseResponse,
    user: { id: 'user-1' },
    authOutage: false,
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                status: opts.status ?? 'active',
                roles: opts.roles ?? ['guard'],
                profile_form_submitted_at: '2026-01-01T00:00:00Z',
                last_accessibility_at: opts.lastAccessibilityAt,
              },
            }),
          }),
        }),
      }),
      rpc: async () => ({ data: opts.gateRow ?? null }),
    },
  })
}

/** An in-process guard in hard mode with the curriculum incomplete — the only
 *  cohort `evaluateGate` hard-locks. */
const LOCKED_GATE_ROW = {
  gate_mode: 'hard',
  employee_type: 'guard',
  employee_status: 'new_guard',
  default_enrollment_status: 'in_progress',
  default_enrollment_assigned_at: '2026-08-01T00:00:00Z',
  has_published_required: true,
  soft_deadline_days: 14,
}

const LONG_AGO = '2026-01-01T00:00:00Z'   // far beyond the 15-day window
const JUST_NOW = new Date().toISOString()

beforeEach(() => {
  mockGate.mockReset()
  mockGetClientIp.mockReset().mockReturnValue(null)
  mockUpdateSession.mockReset()
})

describe('accessibility gate — carries the original destination as ?next=', () => {
  it('preserves a deep link instead of discarding it', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO })
    const res = await middleware(makeReq('/dashboard/documents'))

    expect(res.status).toBe(307)
    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname).toBe('/accessibility/new')
    expect(loc.searchParams.get('next')).toBe('/dashboard/documents')
  })

  it('preserves the deep link’s own query string', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO })
    const res = await middleware(makeReq('/dashboard/admin/manhour/dar?date=2026-08-11&shift=day'))

    const loc = new URL(res.headers.get('location')!)
    expect(loc.searchParams.get('next')).toBe('/dashboard/admin/manhour/dar?date=2026-08-11&shift=day')
  })

  it('omits ?next= for the dashboard root — that is already the default landing', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO })
    const res = await middleware(makeReq('/dashboard'))

    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname).toBe('/accessibility/new')
    expect(loc.searchParams.has('next')).toBe(false)
  })

  it('carries a refreshed auth cookie onto the redirect', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO, refreshedCookie: true })
    const res = await middleware(makeReq('/dashboard/documents'))

    expect(res.cookies.get('sb-access-token')?.value).toBe('refreshed')
  })
})

describe('accessibility gate — who it fires for (unchanged)', () => {
  it('does not fire for a guard who filed recently', async () => {
    signedInAs({ lastAccessibilityAt: JUST_NOW })
    const res = await middleware(makeReq('/dashboard/documents'))

    expect(res.headers.get('location') ?? '').not.toContain('/accessibility/new')
  })

  it('fires for a guard who has never filed', async () => {
    signedInAs({ lastAccessibilityAt: null })
    const res = await middleware(makeReq('/dashboard/documents'))

    expect(new URL(res.headers.get('location')!).pathname).toBe('/accessibility/new')
  })

  it('never fires for admins — they have no employees row to file against', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO, roles: ['admin'] })
    const res = await middleware(makeReq('/dashboard'))

    expect(res.headers.get('location') ?? '').not.toContain('/accessibility/new')
  })

  it('lets the form itself through so the guard can actually reach it', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO })
    const res = await middleware(makeReq('/accessibility/new?next=%2Fdashboard%2Freports%2Fguard'))

    expect(res.status).toBe(200)
  })
})

describe('training hard lock — carries the destination too', () => {
  // Accessibility must be current, or that gate fires first and we'd be
  // testing the wrong redirect.
  const lockedGuard = { lastAccessibilityAt: JUST_NOW, gateRow: LOCKED_GATE_ROW }

  it('preserves the deep link a locked user was opening', async () => {
    signedInAs(lockedGuard)
    const res = await middleware(makeReq('/dashboard/reports/securityassistant/soundoff'))

    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname).toBe('/dashboard/training')
    expect(loc.searchParams.get('next')).toBe('/dashboard/reports/securityassistant/soundoff')
  })

  it('omits ?next= when the lock fires on the dashboard root', async () => {
    signedInAs(lockedGuard)
    const res = await middleware(makeReq('/dashboard'))

    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname).toBe('/dashboard/training')
    expect(loc.searchParams.has('next')).toBe(false)
  })

  it('carries a refreshed auth cookie onto the lock redirect', async () => {
    signedInAs({ ...lockedGuard, refreshedCookie: true })
    const res = await middleware(makeReq('/dashboard/reports/securityassistant/soundoff'))

    expect(res.cookies.get('sb-access-token')?.value).toBe('refreshed')
  })

  it('never gates a duty-safe path, so nothing is captured there', async () => {
    signedInAs(lockedGuard)
    const res = await middleware(makeReq('/dashboard/reports/guard/soundoff'))

    expect(res.headers.get('location')).toBeNull()
  })
})

describe('auth cookies survive every post-session redirect', () => {
  // A token refreshed inside updateSession() is set on `supabaseResponse`; a
  // bare NextResponse.redirect() would drop it and bounce the user to /login
  // on their next click.
  it.each([
    ['inactive user → /pending', '/dashboard', { status: 'pending' as const }, '/pending'],
    ['unsubmitted setup form → /profile-setup', '/dashboard', { status: 'pending' as const, noSetup: true }, '/profile-setup'],
    ['non-admin hitting an admin page → /dashboard', '/dashboard/admin/manhour', {}, '/dashboard'],
    ['signed-in user on /login → /dashboard', '/login', {}, '/dashboard'],
  ])('%s', async (_label, from, opts: any, expectedPath) => {
    const supabaseResponse = NextResponse.next()
    supabaseResponse.cookies.set('sb-access-token', 'refreshed')
    mockUpdateSession.mockResolvedValue({
      supabaseResponse,
      user: { id: 'user-1' },
      authOutage: false,
      supabase: {
        from: () => ({
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  status: opts.status ?? 'active',
                  roles: ['guard'],
                  profile_form_submitted_at: opts.noSetup ? null : '2026-01-01T00:00:00Z',
                  last_accessibility_at: JUST_NOW,
                },
              }),
            }),
          }),
        }),
        rpc: async () => ({ data: null }),
      },
    })

    const res = await middleware(makeReq(from))
    expect(new URL(res.headers.get('location')!).pathname).toBe(expectedPath)
    expect(res.cookies.get('sb-access-token')?.value).toBe('refreshed')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The signed 60s profile verdict cookie.
//
// Middleware used to re-read `profiles` on EVERY authed request — every page,
// every soft navigation, every <Link> prefetch — to answer three stable
// questions. These cover the two things that make caching that safe: the
// cookie is only ever minted for a fully-clear user, and it is bound to one.
// ─────────────────────────────────────────────────────────────────────────────

/** Same as signedInAs, but counts how many times `profiles` was actually read. */
function signedInCounting(opts: {
  lastAccessibilityAt?: string | null
  roles?: string[]
  status?: string
}) {
  const profileReads = vi.fn()
  mockUpdateSession.mockResolvedValue({
    supabaseResponse: NextResponse.next(),
    user: { id: 'user-1' },
    authOutage: false,
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            single: async () => {
              profileReads()
              return {
                data: {
                  status: opts.status ?? 'active',
                  roles: opts.roles ?? ['guard'],
                  profile_form_submitted_at: '2026-01-01T00:00:00Z',
                  last_accessibility_at: opts.lastAccessibilityAt ?? JUST_NOW,
                },
              }
            },
          }),
        }),
      }),
      rpc: async () => ({ data: null }),
    },
  })
  return profileReads
}

function reqWithCookie(pathname: string, cookie: string): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    headers: { accept: 'text/html', cookie },
  })
}

describe('profile verdict cookie', () => {
  it('mints a verdict for a fully-clear guard', async () => {
    signedInCounting({})
    const res = await middleware(makeReq('/dashboard/settings'))

    expect(res.cookies.get(PROFILE_COOKIE_NAME)?.value).toBeTruthy()
  })

  it('a valid cookie replaces the profiles read entirely', async () => {
    const reads = signedInCounting({})
    const value = (await signProfileCookie('user-1', { isAdmin: false }, Date.now()))!
    const res = await middleware(reqWithCookie('/dashboard/settings', `${PROFILE_COOKIE_NAME}=${value}`))

    expect(reads).not.toHaveBeenCalled()
    expect(res.headers.get('location')).toBeNull()
  })

  it('never caches a non-active user, so activating takes effect immediately', async () => {
    signedInCounting({ status: 'pending' })
    const res = await middleware(makeReq('/dashboard'))

    expect(new URL(res.headers.get('location')!).pathname).toBe('/pending')
    expect(res.cookies.get(PROFILE_COOKIE_NAME)).toBeUndefined()
  })

  it('never caches a guard who still owes an accessibility report', async () => {
    signedInCounting({ lastAccessibilityAt: LONG_AGO })
    const res = await middleware(makeReq('/dashboard/admin'))

    expect(new URL(res.headers.get('location')!).pathname).toBe('/accessibility/new')
    expect(res.cookies.get(PROFILE_COOKIE_NAME)).toBeUndefined()
  })

  it('rejects another user’s cookie and falls back to the DB', async () => {
    const reads = signedInCounting({})
    const value = (await signProfileCookie('someone-else', { isAdmin: true }, Date.now()))!
    await middleware(reqWithCookie('/dashboard/settings', `${PROFILE_COOKIE_NAME}=${value}`))

    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('rejects an expired cookie and falls back to the DB', async () => {
    const reads = signedInCounting({})
    const value = (await signProfileCookie('user-1', { isAdmin: false }, Date.now() - 120_000))!
    await middleware(reqWithCookie('/dashboard/settings', `${PROFILE_COOKIE_NAME}=${value}`))

    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('rejects a tampered payload and falls back to the DB', async () => {
    const reads = signedInCounting({})
    const value = (await signProfileCookie('user-1', { isAdmin: false }, Date.now()))!
    const [payload, sig] = value.split('.')
    const forged = `${payload}x.${sig}`
    await middleware(reqWithCookie('/dashboard/settings', `${PROFILE_COOKIE_NAME}=${forged}`))

    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('a cached non-admin verdict still bounces off /dashboard/admin', async () => {
    signedInCounting({})
    const value = (await signProfileCookie('user-1', { isAdmin: false }, Date.now()))!
    const res = await middleware(reqWithCookie('/dashboard/admin', `${PROFILE_COOKIE_NAME}=${value}`))

    expect(new URL(res.headers.get('location')!).pathname).toBe('/dashboard')
  })

  it('is not consulted off /dashboard — /login always reads live', async () => {
    const reads = signedInCounting({})
    const value = (await signProfileCookie('user-1', { isAdmin: false }, Date.now()))!
    await middleware(reqWithCookie('/login', `${PROFILE_COOKIE_NAME}=${value}`))

    expect(reads).toHaveBeenCalledTimes(1)
  })
})

// A phone moved from the old address may be signed in here as someone else (#397). Any forced form shown before the
// "Is this you?" page is filled in by the moved guard under that other account.
describe('the moved-phone identity check comes before anything account-specific', () => {
  const CHECK = '/dashboard/moved?to=%2Fdashboard%2Fnotifications&who=0123456789abcdef'
  const toLogin = (next: string) => `/login?next=${encodeURIComponent(next)}`
  const path = (res: NextResponse) => {
    const loc = res.headers.get('location')
    return loc ? new URL(loc).pathname + new URL(loc).search : null
  }

  it('lets an account that owes the report reach the check, without caching it as clear', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO, refreshedCookie: true })
    const res = await middleware(makeReq(CHECK))

    expect(path(res)).toBeNull()
    expect(res.cookies.get(PROFILE_COOKIE_NAME)).toBeUndefined()
    expect(res.cookies.get('sb-access-token')?.value).toBe('refreshed')
    expect(path(await middleware(makeReq('/dashboard')))).toBe('/accessibility/new')
  })

  it('lets a non-active account reach the check and nothing else', async () => {
    signedInAs({ lastAccessibilityAt: null, status: 'pending' })
    const res = await middleware(makeReq(CHECK))

    expect(path(res)).toBeNull()
    expect(res.cookies.get(PROFILE_COOKIE_NAME)).toBeUndefined()
    expect(path(await middleware(makeReq('/dashboard/notifications')))).toBe('/pending')
  })

  it.each([
    ['owes the report', { lastAccessibilityAt: LONG_AGO }],
    ['is not active', { lastAccessibilityAt: null, status: 'pending' }],
  ])('a signed-in visit to /login for the check goes straight there when the account %s', async (_label, opts) => {
    signedInAs(opts)
    expect(path(await middleware(makeReq(toLogin(CHECK))))).toBe(CHECK)
  })

  it('any other /login next still goes to the form first', async () => {
    signedInAs({ lastAccessibilityAt: LONG_AGO })
    const res = await middleware(makeReq(toLogin('/dashboard/moved-something')))

    expect(path(res)).toBe('/accessibility/new?next=%2Fdashboard%2Fmoved-something')
  })

  it.each(['/dashboard/moved-something', '/dashboard/moved/x'])('does not exempt %s', async (other) => {
    signedInAs({ lastAccessibilityAt: LONG_AGO })
    expect(new URL((await middleware(makeReq(other))).headers.get('location')!).pathname).toBe('/accessibility/new')
  })
})
