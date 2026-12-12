import { describe, it, expect, vi, beforeEach } from 'vitest'

// Owner decision 2026-10-05: the Sound-off & Inspection tabs are for SAs and
// admins. Anyone else must be REDIRECTED to /dashboard — a thrown Forbidden
// renders the 500 crash screen (EWIAPP-1Q). These tests drive the four real
// pages with each role and pin the redirect (and that requireSaOrAdmin, which
// throws, is never reached by a denied role). requireSaOrAdminPage is mocked with the
// real twin's contract (lib/__tests__/auth-inactive-roles.test.ts): signed out -> /login,
// neither SA nor admin -> /dashboard.

let authUser: { id: string } | null = { id: 'u-viewer' }
let viewerRoles: string[] = ['sa']

const requireSaOrAdmin = vi.fn()
// The section gate has its own tests (require-section-view-page, sa-pages-section-gate);
// this file is about the page's own role / scope behaviour.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => authUser),
  getMyProfile: vi.fn(async () => (authUser ? { id: authUser.id, roles: viewerRoles } : null)),
  getMyActiveRoles: vi.fn(async () => (authUser ? viewerRoles : [])),
  requireSaOrAdmin: (...a: unknown[]) => requireSaOrAdmin(...a),
  requireSaOrAdminPage: vi.fn(async () => {
    if (!authUser) throw new Error('redirect /login')
    if (!viewerRoles.some((r) => r === 'sa' || r === 'admin' || r === 'super_admin')) throw new Error('redirect /dashboard')
    return { userId: authUser.id, isAdmin: viewerRoles.includes('admin') }
  }),
}))

vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))

// The inspection pages read roles straight from `profiles`; every other table
// resolves empty. Awaiting any builder chain resolves by table.
function client() {
  return {
    from: (table: string) => {
      const result = table === 'profiles'
        ? { data: { status: 'active', roles: viewerRoles }, error: null }
        : { data: null, error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : () => chain,
      })
      return chain
    },
    // The New McDonald's / Planet Sports pages call sa_last_submission_at.
    rpc: async () => ({ data: null, error: null }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-05T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-05',
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))

import SoundoffPage from '../(tabs)/page'
import McdoTab from '../inspection/mcdonalds/page'
import PsTab from '../inspection/planet-sports/page'
import PsDetList from '../inspection/planet-sports/detachments/page'
import DetList from '../../inspection/det/page'
import NewMcdoSp from '../../mcdonalds/inspection/new/page'
import NewPsSp from '../../planet-sports/inspection/new/page'
import NewPsDet from '../../planet-sports/inspection/det/new/page'
import NewDet from '../../inspection/det/new/page'

function setRoles(roles: string[]) { authUser = { id: 'u-viewer' }; viewerRoles = roles }
function setUser(user: { id: string } | null) { authUser = user }

beforeEach(() => {
  authUser = { id: 'u-viewer' }
  viewerRoles = ['sa']
  requireSaOrAdmin.mockReset()
})

const PAGES = [
  ['Sound-off', () => SoundoffPage({ searchParams: Promise.resolve({}) })],
  ["McDonald's", () => McdoTab({ searchParams: Promise.resolve({}) })],
  ['Planet Sports', () => PsTab({ searchParams: Promise.resolve({}) })],
  ['PS detachments', () => PsDetList()],
] as const

describe.each(PAGES)('%s page gate', (_name, render) => {
  it.each([['supervisor'], ['guard']])('redirects a %s to /dashboard (never throws Forbidden)', async (role) => {
    setRoles([role])
    await expect(render()).rejects.toThrow('redirect /dashboard')
    expect(requireSaOrAdmin).not.toHaveBeenCalled()
  })

  it('redirects a signed-out visitor to /login', async () => {
    setUser(null)
    await expect(render()).rejects.toThrow('redirect /login')
  })
})

// The Sound-off page awaits all its data at the top level, so it only gets the
// deny cases above; the inspection pages hand their data to Suspense children.
describe.each(PAGES.slice(1))('%s tab lets SAs and admins in', (_name, render) => {
  it.each([['sa'], ['admin']])('%s gets a page, not a redirect', async (role) => {
    setRoles([role])
    await expect(render()).resolves.toBeTruthy()
  })
})

// Owner decision 2026-10-06: a supervisor who is not also an SA loses the generic
// Other-Detachments list and the four inspection FILING pages. Every real SA also
// carries `supervisor` ('guard','supervisor','sa'), so the gate keys on
// canOpenSoundoffInspection, never on "is a supervisor". Redirect, never throw.
const WRITE_SIDE_PAGES = [
  ['Other-Detachments list', () => DetList()],
  ["New McDonald's inspection", () => NewMcdoSp()],
  ['New Planet Sports inspection', () => NewPsSp()],
  ['New Planet Sports detachment inspection', () => NewPsDet()],
  ['New detachment inspection', () => NewDet()],
] as const

describe.each(WRITE_SIDE_PAGES)('%s page gate', (_name, render) => {
  it.each([
    [['supervisor']],
    [['guard', 'supervisor']],
    [['guard']],
  ])('redirects %j to /dashboard (never throws Forbidden)', async (roles) => {
    setRoles(roles)
    await expect(render()).rejects.toThrow('redirect /dashboard')
  })

  it('redirects a signed-out visitor to /login', async () => {
    setUser(null)
    await expect(render()).rejects.toThrow('redirect /login')
  })

  it.each([
    [['sa']],
    [['guard', 'supervisor', 'sa']],
    [['admin']],
    [['super_admin']],
    [['department_manager']],
  ])('renders for %j', async (roles) => {
    setRoles(roles)
    await expect(render()).resolves.toBeTruthy()
  })
})
