import type { ReactElement } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The review forms (McDonald's DET, Planet Sports DET) are offered only when the viewer is in the
// admin tier AND can WRITE the page's section (reports-sa) — the same gate the review actions enforce, so the page never
// offers what the server refuses. The real pages run with the REAL getAdminAccess(); only the data
// layer and the heavy children are faked. DM / Super profiles carry no injected 'admin' role.

const h = vi.hoisted(() => ({
  user: { id: 'u-viewer' } as { id: string } | null,
  profile: { roles: [] as string[], admin_classifications: [] as string[] },
  restrictions: [] as { classification: string; section_key: string; restricted_action: string }[],
  tables: {} as Record<string, unknown>,
}))

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => h.user),
  // getAdminAccess grants nothing to a non-active profile (#1433): these viewers are active accounts.
  getMyProfile: vi.fn(async () => (h.profile ? { status: 'active', ...h.profile } : h.profile)),
  getMyProfileRead: vi.fn(async () => ({ profile: h.profile ? { status: 'active', ...h.profile } : h.profile, readFailed: false })),
  findEmployeeIdForUser: vi.fn(async () => null),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-06T00:00:00Z'), getRequestTodayPHT: () => '2026-10-06' }))
function client() {
  return {
    from: (table: string) => {
      const data = table === 'admin_section_restrictions' ? h.restrictions
        : table === 'profiles' ? { status: 'active', roles: h.profile.roles }
        : (h.tables[table] ?? [])
      const result = { data, error: null }
      const chain: unknown = new Proxy({}, {
        get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain),
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
// The page-level view check has its own tests; here the section gate hands back the real snapshot.
vi.mock('@/lib/admin-rbac/require', async (orig) => ({
  ...(await orig<object>()),
  requireSectionViewPage: vi.fn(async () => (await import('@/lib/admin-rbac/access')).getAdminAccess()),
}))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/inspection-view-access', () => ({ canViewSaInspection: vi.fn(async () => true) }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/det/actions', () => ({ reviewSAInspectionDet: vi.fn() }))
// The two detail components are client components with their own tests; expose only what the page hands them.
vi.mock('@/app/dashboard/reports/securityassistant/inspection/det/[id]/InspectionDetDetail', () => ({
  default: (p: { canReview: boolean }) => <div data-testid="mcdo-det" data-can-review={String(p.canReview)} />,
}))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/[id]/PsDetInspectionDetail', () => ({
  default: (p: { canReview: boolean }) => <div data-testid="ps-det" data-can-review={String(p.canReview)} />,
}))

import McdoDetPage from '@/app/dashboard/reports/securityassistant/inspection/det/[id]/page'
import PsDetPage from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/[id]/page'

const inspection = {
  id: 'r-1', submitted_by: 'someone-else', sa_id: null, submitted_at: '2026-09-01T02:00:00Z', review_status: 'pending',
  detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
}

const params = { params: Promise.resolve({ id: 'r-1' }) }
const mount = async (page: (p: typeof params) => Promise<ReactElement>) => render(await page(params))

type Case = {
  name: string
  section: 'reports-sa'
  page: (p: typeof params) => Promise<ReactElement>
  /** the page's marker element + how to read "review form shown" off it */
  shown: () => boolean
}
const flag = (id: string) => () => screen.getByTestId(id).getAttribute('data-can-review') === 'true'
const CASES: Case[] = [
  { name: "McDonald's DET", section: 'reports-sa', page: McdoDetPage, shown: flag('mcdo-det') },
  { name: 'Planet Sports DET', section: 'reports-sa', page: PsDetPage, shown: flag('ps-det') },
]

beforeEach(() => {
  h.user = { id: 'u-viewer' }
  h.profile = { roles: [], admin_classifications: [] }
  h.restrictions = []
  h.tables = {
    sa_inspections_det: inspection,
    sa_inspections_planet_sports_det: inspection,
    clients: { id: 'ps-client' },
    inspection_share_tokens: null,
  }
})
afterEach(cleanup)

describe.each(CASES)('$name page: review form follows admin tier + section write access', ({ section, page, shown }) => {
  it.each([[['department_manager']], [['super_admin']]])('shown for a %j-only viewer, even with a write restriction in the matrix', async (roles) => {
    h.profile = { roles, admin_classifications: [] }
    h.restrictions = [{ classification: 'operations', section_key: section, restricted_action: 'write' }]
    await mount(page)
    expect(shown()).toBe(true)
  })

  it('shown for a classified admin whose classification may write the section', async () => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations'] }
    await mount(page)
    expect(shown()).toBe(true)
  })

  it('hidden for a classified admin whose classification is read-only on the section', async () => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations'] }
    h.restrictions = [{ classification: 'operations', section_key: section, restricted_action: 'write' }]
    await mount(page)
    expect(shown()).toBe(false)
  })

  it('hidden for a non-admin (sa)', async () => {
    h.profile = { roles: ['supervisor', 'sa'], admin_classifications: [] }
    await mount(page)
    expect(shown()).toBe(false)
  })
})
