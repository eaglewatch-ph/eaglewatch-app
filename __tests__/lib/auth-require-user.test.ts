import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGetClaims = vi.fn()
const mockRedirect = vi.fn((path: string) => { throw new Error(`__redirect:${path}`) })

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getClaims: mockGetClaims } }),
}))
vi.mock('next/navigation', () => ({
  redirect: (path: string) => mockRedirect(path),
}))

import { requireUser } from '@/lib/auth'

beforeEach(() => {
  mockGetClaims.mockReset()
})

describe('requireUser (local JWT verification)', () => {
  it('returns user when authenticated', async () => {
    mockGetClaims.mockResolvedValue({
      data: { claims: { sub: 'abc-123', email: 'x@y.com' } },
      error: null,
    })
    const u = await requireUser()
    expect(u.id).toBe('abc-123')
    expect(u.email).toBe('x@y.com')
    // Verification must stay local: the static JWKS is always supplied.
    expect(mockGetClaims.mock.calls[0][1]).toMatchObject({
      jwks: { keys: [expect.objectContaining({ alg: 'ES256' })] },
    })
  })

  it('redirects to /login when signed out', async () => {
    mockGetClaims.mockResolvedValue({ data: null, error: null })
    await expect(requireUser()).rejects.toThrow('__redirect:/login')
  })

  it("signedOut: 'redirect' is the default behaviour", async () => {
    mockGetClaims.mockResolvedValue({ data: null, error: null })
    await expect(requireUser({ signedOut: 'redirect' })).rejects.toThrow('__redirect:/login')
  })

  // An offline-capable form's submit action: a redirect would make Next navigate the tab away and unmount the form (#2034).
  it("signedOut: 'throw' throws the signed-out Error instead of redirecting", async () => {
    mockGetClaims.mockResolvedValue({ data: null, error: null })
    mockRedirect.mockClear()
    const err = await requireUser({ signedOut: 'throw' }).then(() => null, (e) => e)
    expect((err as { digest?: string }).digest).toBe('EW_SIGNED_OUT')
    expect(mockRedirect).not.toHaveBeenCalled()
  })

  it("signedOut: 'throw' still returns the user when signed in", async () => {
    mockGetClaims.mockResolvedValue({ data: { claims: { sub: 'abc-123', email: null } }, error: null })
    expect((await requireUser({ signedOut: 'throw' })).id).toBe('abc-123')
  })
})
