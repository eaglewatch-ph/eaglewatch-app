// Owner decision 2026-10-07: filing an Other Activity is for SAs and the admin tier.
// A supervisor who is not also an SA (and a guard) is REDIRECTED to /dashboard before
// any data loads — never thrown at (a thrown Forbidden renders the 500 crash screen).
// Every real SA also carries `supervisor`, so the gate keys on canOpenSoundoffInspection.
import { describe, it, expect, vi, beforeEach } from 'vitest'

let authUser: { id: string } | null = { id: 'u-viewer' }
let viewerRoles: string[] = ['sa']
const tablesRead: string[] = []

vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => authUser) }))
// The section-view gate (PR C) has its own tests (sa-pages-section-gate + require); here only the page's own logic is under test.
vi.mock('@/lib/admin-rbac/require', async (orig) => ({
  ...(await orig<object>()),
  requireSectionViewPage: vi.fn(async () => ({})),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      tablesRead.push(table)
      const result = table === 'profiles'
        ? { data: { status: 'active', roles: viewerRoles }, error: null }
        : { data: [], error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : () => chain,
      })
      return chain
    },
    rpc: async () => ({ data: null, error: null }),
  })),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-07T00:00:00Z') }))
vi.mock('../new/OtherActivityForm', () => ({ default: () => null }))

import NewOtherActivityPage from '../new/page'

beforeEach(() => { authUser = { id: 'u-viewer' }; viewerRoles = ['sa']; tablesRead.length = 0 })

describe('New Other Activity page gate', () => {
  it.each([[['supervisor']], [['guard', 'supervisor']], [['guard']]])(
    'redirects %j to /dashboard before any data loads',
    async (roles) => {
      viewerRoles = roles
      await expect(NewOtherActivityPage()).rejects.toThrow('redirect /dashboard')
      expect(tablesRead).toEqual(['profiles'])
    },
  )

  it('redirects a signed-out visitor to /login', async () => {
    authUser = null
    await expect(NewOtherActivityPage()).rejects.toThrow('redirect /login')
  })

  it.each([
    [['sa']], [['guard', 'supervisor', 'sa']], [['admin']], [['super_admin']], [['department_manager']],
  ])('renders for %j', async (roles) => {
    viewerRoles = roles
    await expect(NewOtherActivityPage()).resolves.toBeTruthy()
  })
})
