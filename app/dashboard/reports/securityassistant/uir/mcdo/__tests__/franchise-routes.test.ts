import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { makeFranchiseFake } from '@/lib/mcdo-form/__tests__/franchise-fake'

// The Franchise export GET handlers (admin and SA) with mocked auth and the real loader over an in-memory fake. Synthetic data only.

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'

const m = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => undefined),
  saAccess: { isAdmin: false } as { isAdmin: boolean },
  saThrows: false,
  adminAccess: null as unknown,
  sectionOk: true,
  client: null as unknown,
  loadAll: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: () => m.requireAdmin(),
  requireSaOrAdmin: async () => { if (m.saThrows) throw new Error('Forbidden'); return m.saAccess },
}))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: async () => m.adminAccess }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: async () => (m.sectionOk ? { ok: true } : { ok: false, error: 'no' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.client }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-23' }))
vi.mock('@/lib/mcdo-form/franchise-load', async (orig) => {
  const real = await orig<typeof import('@/lib/mcdo-form/franchise-load')>()
  return { ...real, loadFranchiseAll: (...a: Parameters<typeof real.loadFranchiseAll>) => (m.loadAll(...a), real.loadFranchiseAll(...a)) }
})

import { GET as adminGET } from '@/app/dashboard/admin/mcdo-uir-stats/franchise/export/route'
import { GET as saGET } from '../franchise/export/route'

const reportsAdmin = { isSuperAdmin: true, isDepartmentManager: false, isAdmin: true, classifications: [], restrictions: new Set<string>() }
const restrictedAdmin = { isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, classifications: [], restrictions: new Set<string>(['reports-admin']) }

const row = (id: string, post: string) => ({
  id, uir_ref: `UIR-${id}`, incident_date: '2026-11-05T02:00:00Z', incident_type: 'Theft', risk_category: 'blue', detachment_id: post, store_id: null, stores: null,
  guards: { full_name: `Guard ${id}` }, uir_mcdo_sends: { state: 'skipped_franchise', incident_day: '2026-11-05' },
  who_text: null, what_text: `text of ${post === P1 ? 'Alpha' : 'Bravo'}`, when_text: null, where_text: null, why_text: null, how_text: null, actions_taken: null,
})
const req = (path: string, qs = '') => new NextRequest(`http://localhost${path}${qs}`)
const ADMIN_EXPORT = '/dashboard/admin/mcdo-uir-stats/franchise/export'
const SA_EXPORT = '/dashboard/reports/securityassistant/uir/mcdo/franchise/export'

beforeEach(() => {
  vi.clearAllMocks()
  m.saAccess = { isAdmin: false }
  m.saThrows = false
  m.adminAccess = reportsAdmin
  m.sectionOk = true
  m.client = makeFranchiseFake({
    guard_uirs: [row('a1', P1), row('a2', P1), row('b1', P2)],
    detachments: [{ id: P1, name: 'Post Alpha' }, { id: P2, name: 'Post Bravo' }],
  }).client
})

describe('admin Franchise export', () => {
  it('exports exactly the selected post\'s rows and none of the other post\'s text', async () => {
    const res = await adminGET(req(ADMIN_EXPORT, `?post=${P1}`))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="mcdo-franchise-2026-11-23.csv"')
    const text = await res.text()
    expect(text).toContain('UIR-a1')
    expect(text).toContain('UIR-a2')
    expect(text).not.toContain('UIR-b1')
    expect(text).not.toContain('Bravo')
  })

  it('a malformed or repeated post is 400 and the loader is never called (a bad filter must not export every franchise report)', async () => {
    for (const qs of ['?post=nope', '?post=', `?post=${P1}&post=${P2}`, '?month=2026-13']) {
      expect((await adminGET(req(ADMIN_EXPORT, qs))).status).toBe(400)
    }
    expect(m.loadAll).not.toHaveBeenCalled()
  })

  it('an admin without the reports-admin view is refused and nothing is read', async () => {
    m.adminAccess = restrictedAdmin
    expect((await adminGET(req(ADMIN_EXPORT))).status).toBe(403)
    expect(m.loadAll).not.toHaveBeenCalled()
  })
})

describe('SA Franchise export', () => {
  it('a plain SA gets the session-scoped rows', async () => {
    m.adminAccess = { ...restrictedAdmin, isAdmin: false }
    const res = await saGET(req(SA_EXPORT, `?post=${P2}`))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('UIR-b1')
  })

  it('an SA route call by a section-restricted admin is denied and nothing is read (the SA address must not fall through to the admin-wide arm)', async () => {
    m.saAccess = { isAdmin: true }
    m.adminAccess = restrictedAdmin
    expect((await saGET(req(SA_EXPORT))).status).toBe(403)
    expect(m.loadAll).not.toHaveBeenCalled()
  })

  it('an admin who can view reports-admin is redirected to the admin export with the same query, before any read', async () => {
    m.saAccess = { isAdmin: true }
    const res = await saGET(req(SA_EXPORT, `?post=${P1}&month=2026-11`))
    expect(res.status).toBe(307)
    expect(res.headers.get('Location')).toBe(`http://localhost${ADMIN_EXPORT}?post=${P1}&month=2026-11`)
    expect(m.loadAll).not.toHaveBeenCalled()
  })

  it('an invalid filter is 400 for a plain SA and the loader is not called', async () => {
    expect((await saGET(req(SA_EXPORT, '?post=nope'))).status).toBe(400)
    expect(m.loadAll).not.toHaveBeenCalled()
  })
})
