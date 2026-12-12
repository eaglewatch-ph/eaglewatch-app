import { describe, it, expect, vi, beforeEach } from 'vitest'

// /api/awol/* lives outside /dashboard/admin (no middleware backstop) and the pack loaders read through the
// service-role client. canViewSection also admits a profile with admin_classifications but no admin role.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  createSession: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  view: true,
}))

vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))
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

import { GET as printPack } from '../print-pack/[batchId]/route'
import { GET as envelopeSheet } from '../envelope-sheet/[batchId]/route'

const ROUTES = { printPack, envelopeSheet } as const
type Handler = (req: Request, ctx: { params: Promise<{ batchId: string }> }) => Promise<Response>
const call = (GET: Handler) => GET(new Request('http://localhost/api/awol/x/b1'), { params: Promise.resolve({ batchId: 'b1' }) })

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue({ isAdmin: true })
  h.view = true
  h.canViewSection.mockImplementation((a: unknown) => a !== null && h.view)
})

describe.each(Object.entries(ROUTES))('GET /api/awol/%s/[batchId]', (_name, GET) => {
  it('returns 403 for a non-admin who holds deployment via classifications, before any client is constructed', async () => {
    h.getAdminAccess.mockResolvedValue({ isAdmin: false })
    const res = await call(GET as Handler)
    expect(res.status).toBe(403)
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('returns 403 when signed out or when the section is not viewable', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect((await call(GET as Handler)).status).toBe(403)
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.view = false
    expect((await call(GET as Handler)).status).toBe(403)
    expect(h.createAdmin).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin with deployment view gets past the gate', async () => {
    const outcome = await call(GET as Handler).then((r) => r.status, (e: Error) => e.message)
    expect(outcome).not.toBe(403)
    expect(h.canViewSection).toHaveBeenCalledWith({ isAdmin: true }, 'deployment')
  })
})
