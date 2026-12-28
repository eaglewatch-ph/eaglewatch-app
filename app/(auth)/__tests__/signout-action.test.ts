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

beforeEach(() => {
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
})
