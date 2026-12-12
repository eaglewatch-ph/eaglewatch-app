import { describe, it, expect, vi, beforeEach } from 'vitest'

// The transmittal route lives outside /dashboard/admin (no middleware backstop) and signs a URL with the service-role
// client. canViewSection also admits a profile with admin_classifications but no admin role.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  batchRow: { transmittal_pdf_path: 'transmittals/b1.pdf', week_of: '2026-10-26' } as unknown,
  createSignedUrl: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  view: true,
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    h.createAdmin()
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: h.batchRow }) }
    return { from: () => q, storage: { from: () => ({ createSignedUrl: h.createSignedUrl }) } }
  },
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))

import { GET } from '../route'

const call = () => GET(new Request('http://localhost/api/awol/transmittal/b1'), { params: Promise.resolve({ batchId: 'b1' }) })

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue({ isAdmin: true })
  h.view = true
  h.canViewSection.mockImplementation((a: unknown) => a !== null && h.view)
  h.createSignedUrl.mockResolvedValue({ data: { signedUrl: 'https://signed.example.test/t.pdf' } })
})

describe('GET /api/awol/transmittal/[batchId]', () => {
  it('redirects an admin with deployment view to the signed URL (reaches the service-role read)', async () => {
    const res = await call()
    expect(h.createAdmin).toHaveBeenCalledTimes(1)
    expect(h.createSignedUrl).toHaveBeenCalledWith('transmittals/b1.pdf', 600)
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('https://signed.example.test/t.pdf')
  })

  it('returns 403 for a non-admin who holds deployment via classifications, before any service-role read', async () => {
    h.getAdminAccess.mockResolvedValue({ isAdmin: false })
    const res = await call()
    expect(res.status).toBe(403)
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSignedUrl).not.toHaveBeenCalled()
  })

  it('returns 403 when signed out or when the section is not viewable', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect((await call()).status).toBe(403)
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.view = false
    expect((await call()).status).toBe(403)
    expect(h.createAdmin).not.toHaveBeenCalled()
  })
})
