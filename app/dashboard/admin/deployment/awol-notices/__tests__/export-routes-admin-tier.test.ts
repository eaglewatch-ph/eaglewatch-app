import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// The AWOL CSV exports sit under /dashboard/admin but a route handler skips the segment layout. canViewSection also
// admits a profile with admin_classifications but no admin role, while loadEmployeePii reads closed employees columns
// (contact number, home address) with the service-role client — so each export needs the admin tier too, and must
// answer 403 before any client is constructed.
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

import { GET as review } from '../export/route'
import { GET as active } from '../active/export/route'
import { GET as resolved } from '../resolved/export/route'
import { GET as batch } from '../batch/export/route'
import { GET as addresses } from '../addresses/export/route'

const ROUTES = { review, active, resolved, batch, addresses } as const
const call = (GET: (r: NextRequest) => Promise<Response>) => GET(new NextRequest('http://localhost/export?batchId=b1'))

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue({ isAdmin: true })
  h.view = true
  h.canViewSection.mockImplementation((a: unknown) => a !== null && h.view)
})

describe.each(Object.entries(ROUTES))('%s export route', (_name, GET) => {
  it('returns 403 for a non-admin who holds deployment via classifications, before any client is constructed', async () => {
    h.getAdminAccess.mockResolvedValue({ isAdmin: false })
    const res = await call(GET as (r: NextRequest) => Promise<Response>)
    expect(res.status).toBe(403)
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('returns 403 when signed out or when the section is not viewable', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect((await call(GET as (r: NextRequest) => Promise<Response>)).status).toBe(403)
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.view = false
    expect((await call(GET as (r: NextRequest) => Promise<Response>)).status).toBe(403)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin with deployment view gets past the gate', async () => {
    await expect(call(GET as (r: NextRequest) => Promise<Response>)).rejects.toThrow('stop: past the gate')
    expect(h.canViewSection).toHaveBeenCalledWith({ isAdmin: true }, 'deployment')
  })
})
