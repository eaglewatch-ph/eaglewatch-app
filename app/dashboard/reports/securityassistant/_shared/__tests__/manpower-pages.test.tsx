import { describe, it, expect, vi, beforeEach } from 'vitest'

// The two SA Manpower pages (McDonald's, Planet Sports). A failed guard list read used to leave the guard picker short
// with no notice, and "+ Add Branch" wrote a `stores` row where a branch is a detachment.
const CLIENT = '11111111-1111-4111-8111-111111111111'
const viewer = vi.hoisted(() => ({ isAdmin: true, edit: [] as string[] }))
const roster = vi.hoisted(() => ({ failed: false }))

vi.mock('@/lib/auth', () => ({
  requireSaOrAdminPage: async () => ({ userId: 'u1', isAdmin: viewer.isAdmin, isSa: !viewer.isAdmin }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  // As the real one: no admin access (a non-admin viewer) edits nothing.
  canEditSection: (a: unknown, key: string) => !!a && viewer.edit.includes(key),
  canViewSection: () => false,
}))
vi.mock('@/lib/dtr-scope', () => ({ getManpowerEditableDetachmentIds: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-01-15' }))
vi.mock('@/lib/manpower/guard-phones', () => ({
  loadManpowerPhones: async () => ({ failed: false, slotPhones: new Map(), tempOutPhones: new Map() }),
  withSlotPhones: (rows: unknown[]) => rows,
  withTempOutPhones: (rows: unknown[]) => rows,
}))
vi.mock('@/app/dashboard/admin/master-lists/_shared/guard-options-loader', () => ({
  loadGuardOptions: async () => ({ options: [], pickerPhonesFailed: false, rosterFailed: roster.failed }),
}))
vi.mock('@/lib/store-groups/snapshot', () => {
  const empty = () => ({ branches: [], names: [] })
  return { loadStoreGroups: async () => empty(), emptySnapshot: empty }
})
vi.mock('@/lib/store-groups/server', () => ({ resolveCanEditGroups: async () => false }))
vi.mock('@/app/dashboard/admin/master-lists/_shared/UndoRedoProvider', () => ({
  UndoRedoProvider: ({ children }: { children: React.ReactNode }) => children,
  UndoRedoToolbar: () => null,
}))
vi.mock('@/app/dashboard/admin/master-lists/_shared/UnlinkedSlotsBanner', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/master-lists/stores/TempOutSection', () => ({ default: () => null }))
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/PlanetSportsTabBar', () => ({ default: () => null }))
vi.mock('@/components/reports/ManpowerCollapse', () => ({
  ManpowerCollapseProvider: ({ children }: { children: React.ReactNode }) => children,
  CollapsibleSA: () => null,
  ExpandCollapseAllButton: () => null,
}))
vi.mock('@/components/reports/StoreHashJump', () => ({ default: () => null }))
vi.mock('@/components/store-groups/GroupsStrip', () => ({ default: () => null, GroupsUnavailableNotice: () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      // One ended branch: it gives the page its client id without a row to draw.
      const data = table === 'detachments' ? [{ id: 'd1', client_id: CLIENT, name: 'Demo Branch', status: 'terminated' }] : []
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'eq', 'is', 'in', 'range']) c[m] = () => c
      c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve({ data, error: null }).then(res, rej)
      return c
    },
  }),
}))

import { renderToStaticMarkup } from 'react-dom/server'
import McDonaldsPage from '../../mcdonalds/manpower/page'
import PlanetSportsPage from '../../planet-sports/manpower/page'

beforeEach(() => {
  viewer.isAdmin = true
  viewer.edit = []
  roster.failed = false
})

describe.each([
  ['McDonald\'s', McDonaldsPage],
  ['Planet Sports', PlanetSportsPage],
])('%s Manpower page', (_client, Page) => {
  const html = async () => renderToStaticMarkup(await Page())

  it('says when the guard list did not load, and only then', async () => {
    const notice = 'guard list (the guard search may miss people)'
    expect(await html()).not.toContain(notice)
    roster.failed = true
    expect(await html()).toContain(notice)
  })

  it('an admin who can edit clients gets Add Branch, opening Add Detachment with the client preselected', async () => {
    viewer.edit = ['clients']
    expect(await html()).toMatch(
      new RegExp(`<a[^>]*href="/dashboard/admin/clients/detachments/new\\?client_id=${CLIENT}"[^>]*>\\+ Add Branch</a>`),
    )
  })

  it('no Add Branch for an admin who can edit only master lists, or for an SA', async () => {
    viewer.edit = ['master-lists']
    expect(await html()).not.toContain('Add Branch')
    viewer.isAdmin = false
    expect(await html()).not.toContain('Add Branch')
  })
})
