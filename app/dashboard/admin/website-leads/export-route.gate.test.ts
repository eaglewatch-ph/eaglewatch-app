import { describe, it, expect, vi, beforeEach } from 'vitest'

// The leads CSV (inquiry contacts, applicant names, mobiles, license numbers) is a route handler, so
// the website-leads layout gate does not cover it: the route repeats requireAdminSection('website-leads')
// like survey-ics and proposal-pdf. Before this, any admin (requireAdmin only) could download it, even
// one whose classification is barred from the section.

const { getAdminAccess, canViewSection, createClient } = vi.hoisted(() => ({
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT:${to}`) },
}))

/** Query builder answering every chained call with itself and resolving to no rows. */
function queryStub(): any {
  const result = { data: [], error: null }
  const proxy: any = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return undefined
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(result).then(res, rej)
      return () => proxy
    },
  })
  return proxy
}

const req = () => ({ nextUrl: new URL('http://localhost/dashboard/admin/website-leads/export?tab=inquiries') }) as never

beforeEach(() => {
  vi.clearAllMocks()
  createClient.mockResolvedValue({ from: () => queryStub() })
  getAdminAccess.mockResolvedValue({ userId: 'u1', isAdmin: true, roles: ['admin'] })
})

describe('GET /dashboard/admin/website-leads/export', () => {
  it('lets an admin who can view website-leads download the CSV', async () => {
    canViewSection.mockReturnValue(true)
    const { GET } = await import('./export/route')
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(canViewSection).toHaveBeenCalledWith(expect.anything(), 'website-leads')
  })

  it('redirects an admin whose classification cannot view website-leads, before any lead is read', async () => {
    canViewSection.mockReturnValue(false)
    const { GET } = await import('./export/route')
    await expect(GET(req())).rejects.toThrow('NEXT_REDIRECT:/dashboard')
    expect(createClient).not.toHaveBeenCalled()
  })
})
