import { describe, it, expect, vi, beforeEach } from 'vitest'

// requireSAScope() is the gate for DTR / sound-off / exam-score WRITES, and its
// `isAdmin` unscopes them (every detachment, closed-period bypass). It follows the admin
// TIER (isAdminRole: admin / super_admin / department_manager), never the injected
// 'admin' bit: a department_manager-only and a super_admin-only profile are admitted
// and unscoped, so the gate survives that bit's retirement. The DTR pages mirror it
// exactly so no edit button shows that the action will refuse.

let viewerRoles: string[] = []
let viewerStatus = 'active'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u-viewer' } } }) },
    from: () => {
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'single'
          ? async () => ({ data: { roles: viewerRoles, status: viewerStatus }, error: null })
          : () => chain,
      })
      return chain
    },
  })),
}))

import { requireSAScope } from '../dtr-scope'

beforeEach(() => { viewerRoles = []; viewerStatus = 'active' })

describe('requireSAScope follows the admin tier', () => {
  it('gives the literal admin role the unscoped write flag', async () => {
    viewerRoles = ['admin']
    expect(await requireSAScope()).toMatchObject({ error: null, isAdmin: true })
  })

  it.each([['super_admin'], ['department_manager']])(
    'admits a %s-only profile (no injected admin bit) to the unscoped write scope',
    async (role) => {
      viewerRoles = [role]
      expect(await requireSAScope()).toMatchObject({ error: null, isAdmin: true })
    },
  )

  it('admits an SA with the scoped (non-admin) flag', async () => {
    viewerRoles = ['sa']
    expect(await requireSAScope()).toMatchObject({ error: null, isAdmin: false })
  })

  it('admits a supervisor with the scoped (non-admin) flag', async () => {
    viewerRoles = ['supervisor']
    expect(await requireSAScope()).toMatchObject({ error: null, isAdmin: false })
  })

  it('refuses a guard', async () => {
    viewerRoles = ['guard']
    expect(await requireSAScope()).toMatchObject({ error: 'Not authorised', isAdmin: false })
  })

  // A deactivated / pending account keeps its stored roles and middleware skips its status check while the 60s profile
  // cookie is warm (and does no status check on /api at all): it must get no role here, so no admin unscoping.
  it.each([['admin'], ['super_admin'], ['department_manager'], ['sa'], ['supervisor']])(
    'refuses a non-active %s (no role, no admin unscoping)',
    async (role) => {
      for (const status of ['inactive', 'pending', 'rejected']) {
        viewerRoles = [role]
        viewerStatus = status
        expect(await requireSAScope()).toMatchObject({ error: 'Not authorised', user: null, isAdmin: false })
      }
    },
  )
})
