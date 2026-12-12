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
