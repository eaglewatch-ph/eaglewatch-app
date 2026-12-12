import { beforeEach, describe, expect, it, vi } from 'vitest'

// The old SA address (/uir/mcdo and /uir/mcdo/held): an admin who can view the reports-admin section is sent to the admin tabs
// (query kept); an SA is NOT redirected and still reads their own stores through loadMcdoProgress({ access }). Synthetic data only.

const m = vi.hoisted(() => ({
  adminAccess: null as unknown,
  saAccess: { isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] } as { isAdmin: boolean; storeIds: string[]; detachmentIds: string[] },
  session: { tag: 'session-client' },
  loadFranchise: vi.fn(async (..._a: unknown[]) => ({ rows: [], total: 0, page: 1, pageSize: 50, posts: [] })),
  countFranchise: vi.fn(async (..._a: unknown[]) => 4),
  progressView: vi.fn((_p: unknown) => null),
  loadProgress: vi.fn(async (..._a: unknown[]) => ({ generatedAt: 'x' })),
  loadHeld: vi.fn(async (..._a: unknown[]) => ({ rows: [] })),
}))

vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`) },
  notFound: () => { throw new Error('NOT_FOUND') },
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.session }))
vi.mock('@/lib/mcdo-form/franchise-load', async (orig) => ({ ...(await orig<typeof import('@/lib/mcdo-form/franchise-load')>()), loadFranchisePage: m.loadFranchise, countFranchise: m.countFranchise }))
vi.mock('../franchise/FranchiseView', () => ({ default: () => null }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => m.saAccess, requireSaOrAdminPage: async () => m.saAccess }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => undefined, requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: async () => m.adminAccess }))
vi.mock('@/lib/mcdo-form/progress', () => ({ loadMcdoProgress: m.loadProgress }))
vi.mock('../held/load-held', () => ({ loadHeld: m.loadHeld }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('../McdoProgressView', () => ({ default: (p: unknown) => m.progressView(p) }))
vi.mock('../held/HeldView', () => ({ default: () => null }))

import ProgressPage from '../page'
import McdoProgressViewMock from '../McdoProgressView'
import HeldPage from '../held/page'
import FranchisePage from '../franchise/page'

const reportsAdmin = { isSuperAdmin: true, isDepartmentManager: false, isAdmin: true, classifications: [], restrictions: new Set<string>() }
const sa = { isSuperAdmin: false, isDepartmentManager: false, isAdmin: false, classifications: [], restrictions: new Set<string>() }

const plainSa = { isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }
beforeEach(() => { m.loadProgress.mockClear(); m.loadHeld.mockClear(); m.loadFranchise.mockClear(); m.countFranchise.mockClear(); m.progressView.mockClear(); m.saAccess = plainSa })

/** The props of the McdoProgressView element a page returned (the element is not rendered, so read its props from the tree). */
function progressProps(node: any): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null
  if (node.type === McdoProgressViewMock) return node.props
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) { const hit = progressProps(k); if (hit) return hit }
  return null
}

describe('SA address for McDo UIR Stats', () => {
  it('sends an admin who can view reports-admin to the admin Progress tab, before reading anything', async () => {
    m.adminAccess = reportsAdmin
    await expect(ProgressPage()).rejects.toThrow('REDIRECT:/dashboard/admin/mcdo-uir-stats/progress')
    expect(m.loadProgress).not.toHaveBeenCalled()
  })

  it('keeps an SA on the page and loads their own scope', async () => {
    m.adminAccess = sa
    await ProgressPage()
    expect(m.loadProgress).toHaveBeenCalledWith({ access: m.saAccess })
  })

  it('sends an admin from Held to the admin Held tab keeping reason and page, and leaves an SA on the SA list', async () => {
    m.adminAccess = reportsAdmin
    await expect(HeldPage({ searchParams: Promise.resolve({ reason: 'no_store_link', page: '3' }) })).rejects.toThrow('REDIRECT:/dashboard/admin/mcdo-uir-stats/held?reason=no_store_link&page=3')
    m.adminAccess = sa
    await HeldPage({ searchParams: Promise.resolve({ reason: 'no_store_link', page: '3' }) })
    expect(m.loadHeld).toHaveBeenCalledWith({ reason: 'no_store_link', page: '3' })
  })

  it('the SA Progress page shows the franchise line to a plain SA, counted through the session client', async () => {
    m.adminAccess = sa
    const props = progressProps(await ProgressPage())
    expect(m.countFranchise).toHaveBeenCalledWith(m.session)
    expect(props).toMatchObject({ franchise: 4, franchisePath: '/dashboard/reports/securityassistant/uir/mcdo/franchise' })
  })

  it('the SA Progress page shows no franchise line to a section-restricted admin and counts nothing', async () => {
    m.saAccess = { ...plainSa, isAdmin: true }
    m.adminAccess = { ...sa, isAdmin: true, restrictions: new Set(['reports-admin']) }
    const props = progressProps(await ProgressPage())
    expect(m.countFranchise).not.toHaveBeenCalled()
    expect(props?.franchise).toBeNull()
  })
})

describe('SA address for the Franchise list', () => {
  const sp = (o: Record<string, string | string[]>) => ({ searchParams: Promise.resolve(o) })
  const POST = '11111111-1111-4111-8111-111111111111'

  it('sends an admin who can view reports-admin to the admin tab keeping post and month, before reading anything', async () => {
    m.saAccess = { ...plainSa, isAdmin: true }
    m.adminAccess = reportsAdmin
    await expect(FranchisePage(sp({ post: POST, month: '2026-11' }))).rejects.toThrow(`REDIRECT:/dashboard/admin/mcdo-uir-stats/franchise?post=${POST}&month=2026-11`)
    // a repeated post stays repeated (it must stay invalid on the admin tab, not collapse to no filter)
    await expect(FranchisePage(sp({ post: [POST, POST] }))).rejects.toThrow(`franchise?post=${POST}&post=${POST}`)
    expect(m.loadFranchise).not.toHaveBeenCalled()
  })

  it('an admin-tier caller without reports-admin view is denied on the SA address and nothing is read', async () => {
    m.saAccess = { ...plainSa, isAdmin: true }
    m.adminAccess = { ...sa, isAdmin: true, restrictions: new Set(['reports-admin']) }
    await expect(FranchisePage(sp({}))).rejects.toThrow('NOT_FOUND')
    expect(m.loadFranchise).not.toHaveBeenCalled()
  })

  it('a plain SA reads through the session client', async () => {
    m.adminAccess = sa
    await FranchisePage(sp({ post: POST }))
    expect(m.loadFranchise).toHaveBeenCalledWith(m.session, { post: POST, month: null }, 1)
  })

  it('an invalid filter reads nothing for a plain SA', async () => {
    m.adminAccess = sa
    await FranchisePage(sp({ post: 'nope' }))
    expect(m.loadFranchise).not.toHaveBeenCalled()
  })

  it('the invalid-filter state offers a clear link to the unfiltered base path, and still no export link', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { default: RealView } = await vi.importActual<typeof import('../franchise/FranchiseView')>('../franchise/FranchiseView')
    const html = renderToStaticMarkup(createElement(RealView, { result: { ok: false }, basePath: '/dashboard/reports/securityassistant/uir/mcdo/franchise', scopeNote: '' }))
    expect(html).toContain('That filter is not valid.')
    expect(html).toContain('href="/dashboard/reports/securityassistant/uir/mcdo/franchise"')
    expect(html).not.toContain('Export CSV')
  })
})
