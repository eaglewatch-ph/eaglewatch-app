import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2034: createClient skips pure cookie deletions inside server actions; a deliberate sign-out
// must opt out, otherwise the session cookies would survive the click.

const mockSignOut = vi.fn()
const mockCreateClient = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: (...a: unknown[]) => mockCreateClient(...a),
}))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { staff: { signout: 'staff.signout' } },
  logAuditEvent: vi.fn(async () => {}),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`)
  },
}))

const { signOutAction } = await import('@/app/(auth)/signout-action')
const { POST } = await import('@/app/auth/signout/route')
const { logAuditEvent } = await import('@/lib/audit-log')

beforeEach(() => {
  vi.mocked(logAuditEvent).mockClear()
  mockSignOut.mockReset().mockResolvedValue({ error: null })
  mockCreateClient.mockReset().mockResolvedValue({ auth: { signOut: mockSignOut } })
})

describe('signOutAction', () => {
  it('creates its client with allowSessionClear so the cookies are really cleared', async () => {
    await expect(signOutAction()).rejects.toThrow('NEXT_REDIRECT:/login')
    expect(mockCreateClient).toHaveBeenCalledWith({ allowSessionClear: true })
    expect(mockSignOut).toHaveBeenCalledTimes(1)
  })
})

// Without `next`, "Sign in with my own account" on /dashboard/moved signs in straight to a dashboard, never asking who
// is on the phone again (#397).
describe('signOutAction return path', () => {
  const form = (next?: string) => {
    const data = new FormData()
    if (next !== undefined) data.set('next', next)
    return data
  }
  const landing = (data?: FormData) => signOutAction(data).then(() => 'resolved', (e: Error) => e.message)

  it('keeps an in-app next on the login redirect', async () => {
    const next = '/dashboard/moved?to=%2Fdashboard&who=0123456789abcdef'
    expect(await landing(form(next))).toBe(`NEXT_REDIRECT:/login?next=${encodeURIComponent(next)}`)
    expect(mockSignOut).toHaveBeenCalledTimes(1)
  })

  it.each([['an absolute URL', 'https://evil.example/dashboard'], ['//host', '//evil.example/dashboard']])('drops %s', async (_label, next) => {
    expect(await landing(form(next))).toBe('NEXT_REDIRECT:/login')
  })

  it('goes to bare /login when the form carries no next', async () => {
    expect(await landing(form())).toBe('NEXT_REDIRECT:/login')
  })

  it('still goes to /login when the auth service answers an error', async () => {
    mockSignOut.mockResolvedValue({ error: new Error('auth down') })
    expect(await landing()).toBe('NEXT_REDIRECT:/login')
  })
})

// #716: the way out for a person the account gates block, whose signOutAction the middleware refuses.
describe('POST /auth/signout', () => {
  const post = (headers: Record<string, string>) =>
    POST(new Request('http://app.test/auth/signout', { method: 'POST', headers: { host: 'app.test', ...headers } }))
  const sameOrigin = { origin: 'http://app.test' }

  // Catches: another site signing a person out, or a refused call still leaving an audit row.
  it.each([['another origin', { origin: 'https://evil.example' }], ['no origin', {}], ['a malformed origin', { origin: 'null' }]])('refuses %s', async (_label, headers) => {
    expect((await post(headers as Record<string, string>)).status).toBe(403)
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Catches: the audit row written after the session is gone (it would read 'anonymous').
  it('writes the audit row, then clears the session, and answers 204 uncached', async () => {
    const res = await post(sameOrigin)
    expect(res.status).toBe(204)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(mockCreateClient).toHaveBeenCalledWith({ allowSessionClear: true })
    expect(vi.mocked(logAuditEvent).mock.invocationCallOrder[0]).toBeLessThan(mockSignOut.mock.invocationCallOrder[0])
  })

  // Catches: a 204 for a session that is still there, so the person thinks they signed out of a shared phone.
  it.each([
    ['returns an error', () => mockSignOut.mockResolvedValue({ error: new Error('auth down') })],
    ['throws', () => mockSignOut.mockRejectedValue(new Error('network'))],
  ])('answers 500 when signOut %s', async (_label, arrange) => {
    arrange()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await post(sameOrigin)).status).toBe(500)
    err.mockRestore()
  })
})
