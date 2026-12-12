import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  consume: vi.fn(async (_t: string): Promise<string> => 'linked'),
  exchange: vi.fn(async (_c: string): Promise<{ error: { message: string } | null }> => ({ error: null })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { exchangeCodeForSession: (c: string) => m.exchange(c), verifyOtp: async () => ({ error: null }) } }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined), AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }))
vi.mock('@/lib/training/invite-consume', () => ({ consumeTrainingInvite: m.consume }))

import { GET } from './route'

beforeEach(() => { vi.clearAllMocks(); m.consume.mockResolvedValue('linked'); m.exchange.mockResolvedValue({ error: null }) })

// Catches (R5-B1): a signed-in self sign-up login whose invite redemption was refused landing silently on the dashboard with no word why.
describe('auth callback invite redemption', () => {
  it('sends a refused self sign-up to the code page with the fixed account_exists state', async () => {
    m.consume.mockResolvedValue('account_exists')
    const res = await GET(new Request('https://app.example.invalid/auth/callback?code=abc&invite=tok%201&next=/dashboard/training'))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/auth/training-code?invite=tok%201&state=account_exists')
  })
  it('still goes to next after a linked redemption', async () => {
    const res = await GET(new Request('https://app.example.invalid/auth/callback?code=abc&invite=tok&next=/dashboard/training'))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/dashboard/training')
  })
})

// Catches (#3368): the page a link pointed to being lost after Google sign-in, and (open redirect) a cookie or query value steering a
// freshly signed-in person off-site.
describe('auth callback return path', () => {
  const req = (url: string, cookie?: string) => new Request(url, cookie ? { headers: { cookie } } : undefined)
  const BASE = 'https://app.example.invalid/auth/callback?code=abc'

  it('lands on the path in the ew_login_next cookie and expires the cookie', async () => {
    const res = await GET(req(BASE, `ew_login_next=${encodeURIComponent('/dashboard/reports?x=1')}`))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/dashboard/reports?x=1')
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('ew_login_next=;')
    expect(setCookie).toContain('Path=/auth/callback')
    expect(setCookie.toLowerCase()).toMatch(/max-age=0|expires=/)
  })

  it('a query next wins over the cookie', async () => {
    const res = await GET(req(`${BASE}&next=/dashboard/training`, `ew_login_next=${encodeURIComponent('/dashboard/reports')}`))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/dashboard/training')
  })

  it.each(['//evil.example', 'https://evil.example', '/\\evil.example', '/\\evil'])('an unsafe cookie value %s lands on /dashboard', async (bad) => {
    const res = await GET(req(BASE, `ew_login_next=${encodeURIComponent(bad)}`))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/dashboard')
  })

  it.each(['//evil.example', 'https://evil.example', '/\\evil'])('an unsafe query next %s lands on /dashboard', async (bad) => {
    const res = await GET(req(`${BASE}&next=${encodeURIComponent(bad)}`))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/dashboard')
  })

  it('a failed code exchange expires the cookie and keeps the destination on the retry link', async () => {
    // Catches (#3368 R1-B2): the retry from the "sign-in failed" page landing on /dashboard instead of the page the link pointed to.
    m.exchange.mockResolvedValue({ error: { message: 'bad code' } })
    const res = await GET(req(BASE, `ew_login_next=${encodeURIComponent('/dashboard/reports?x=1')}`))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/login?error=auth_failed&next=%2Fdashboard%2Freports%3Fx%3D1')
    expect(res.headers.get('set-cookie') ?? '').toContain('ew_login_next=;')
  })

  it('a failed code exchange with no destination keeps the bare failure link', async () => {
    m.exchange.mockResolvedValue({ error: { message: 'bad code' } })
    const res = await GET(req(BASE))
    expect(res.headers.get('location')).toBe('https://app.example.invalid/login?error=auth_failed')
  })
})
