import { describe, it, expect, vi, beforeEach } from 'vitest'

// Route handlers skip the segment layout. requireAdminSection admits a profile with admin_classifications but no admin
// role, and the export loader enriches rows with contact numbers read through the service-role client
// (loadEmployeePii), so the PDF must also require the admin tier.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  createSession: vi.fn(),
  requireAdminSection: vi.fn(),
  redirect: vi.fn(),
}))

vi.mock('next/navigation', () => ({ redirect: h.redirect }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => {
    h.createAdmin()
    throw new Error('stop: past the gate')
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    h.createSession()
    throw new Error('stop: past the gate')
  },
}))

import { GET } from '../export-pdf/route'

const redirectError = (to: string) =>
  Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;replace;${to};307;` })
const call = () => GET(new Request('http://localhost/dashboard/admin/discipline-cases/export-pdf'))

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.redirect.mockImplementation((to: string) => {
    throw redirectError(to)
  })
})

describe('discipline-cases export-pdf route', () => {
  it('redirects a classified non-admin to /dashboard before any client is constructed', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false })
    await expect(call()).rejects.toThrow('NEXT_REDIRECT:/dashboard')
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin gets past the gate and reaches the loader', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call()
    expect(h.requireAdminSection).toHaveBeenCalledWith('discipline')
    expect(h.redirect).not.toHaveBeenCalled()
    // the loader fails on the stubbed clients, which pdfErrorResponse turns into its fallback page
    expect(h.createSession.mock.calls.length + h.createAdmin.mock.calls.length).toBeGreaterThan(0)
    expect(res.status).toBe(500)
  })
})
