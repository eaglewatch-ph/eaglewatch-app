import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// Route handlers skip the HR layout. requireAdminSection admits a profile with admin_classifications but no admin role,
// and these exports read through the service-role client (RLS bypass), so each must also require the admin tier.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  requireAdminSection: vi.fn(),
  redirect: vi.fn(),
}))

vi.mock('next/navigation', () => ({ redirect: h.redirect }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    h.createAdmin()
    throw new Error('stop: past the gate')
  },
}))

import { GET as retention } from '../retention-worklist/export/route'
import { GET as subreason } from '../subreason-worklist/export/route'
import { GET as backfill } from '../backfill/export/route'
import { GET as awol90 } from '../awol-90d/export/route'

const ROUTES = { retention, subreason, backfill, awol90 } as const
const req = () => new NextRequest('http://localhost/export')

beforeEach(() => {
  vi.clearAllMocks()
  h.redirect.mockImplementation((to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`)
  })
})

describe.each(Object.entries(ROUTES))('%s export route', (_name, GET) => {
  it('redirects a classified non-admin to /dashboard before any service-role read', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false })
    await expect(GET(req())).rejects.toThrow('NEXT_REDIRECT:/dashboard')
    expect(h.createAdmin).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin gets past the gate and reaches the service-role client', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    await expect(GET(req())).rejects.toThrow('stop: past the gate')
    expect(h.requireAdminSection).toHaveBeenCalledWith('human-resources')
    expect(h.createAdmin).toHaveBeenCalledTimes(1)
  })
})
