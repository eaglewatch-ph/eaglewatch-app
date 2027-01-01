import { describe, it, expect, vi, beforeEach } from 'vitest'

// findPlacements reads an employee's home address (loadOneEmployeePii) and the placement sites with the service-role
// client. requireAdminSection admits a profile with admin_classifications but no admin role, so the action must
// additionally require the admin tier.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  requireAdmin: vi.fn(),
  loadOneEmployeePii: vi.fn(),
  loadPlacementSites: vi.fn(),
  getUser: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: h.getUser },
    from: () => {
      const q: any = {
        select: () => q, eq: () => q,
        maybeSingle: async () => ({ data: { full_name: 'Synthetic Guard' }, error: null }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: h.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSection: h.requireAdminSection,
  requireAdminSectionEdit: vi.fn(),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: h.loadOneEmployeePii }))
vi.mock('@/lib/placement/data', () => ({ loadPlacementSites: h.loadPlacementSites }))
vi.mock('@/lib/placement/rank', () => ({ rankSites: () => [] }))
vi.mock('@/lib/experience/minimums', () => ({ crewExperienceByDetachment: vi.fn() }))
vi.mock('@/lib/detachments/geocode', () => ({ geocodeQuery: vi.fn(), resolveMapsShortLink: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'limited' }),
}))

import { findPlacements } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  h.requireAdminSection.mockResolvedValue({ isAdmin: true })
  h.requireAdmin.mockResolvedValue(undefined)
  h.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } } })
  h.loadPlacementSites.mockResolvedValue([])
  h.loadOneEmployeePii.mockResolvedValue(null)
})

describe('findPlacements', () => {
  it('searches placement sites for an admin with human-resources view', async () => {
    const r = await findPlacements({ lat: 14.5, lng: 121 })
    expect(r).toMatchObject({ ok: true })
    expect(h.loadPlacementSites).toHaveBeenCalledTimes(1)
  })

  it('answers with an error when the sites cannot be loaded, not with a search result', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.loadPlacementSites.mockRejectedValue(new Error('read timed out'))
    await expect(findPlacements({ lat: 14.5, lng: 121 })).resolves.toEqual({ error: "Couldn't load the sites. Try again." })
    spy.mockRestore()
  })

  it('refuses a non-admin who holds human-resources via classifications: no service-role read happens', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    await expect(findPlacements({ employeeId: 'emp-1' })).rejects.toThrow('Forbidden')
    expect(h.loadOneEmployeePii).not.toHaveBeenCalled()
    expect(h.loadPlacementSites).not.toHaveBeenCalled()
    expect(h.getUser).not.toHaveBeenCalled()
  })

  it('refuses a caller the section gate turns away', async () => {
    h.requireAdminSection.mockRejectedValue(new Error('NEXT_REDIRECT'))
    await expect(findPlacements({ lat: 1, lng: 1 })).rejects.toThrow('NEXT_REDIRECT')
    expect(h.requireAdmin).not.toHaveBeenCalled()
    expect(h.loadPlacementSites).not.toHaveBeenCalled()
  })
})
