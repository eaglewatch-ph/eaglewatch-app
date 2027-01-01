import { describe, expect, it } from 'vitest'
import { HUBS, HUB_IDS, hubPaths, hubTabForPath, hubTabOpenable, visibleHubTabs, type HubId } from '../hubs'
import { NAV_SECTIONS, isGroup, type NavLink } from '../admin-nav'
import { isNavLinkActive } from '../active'
import { sectionKeyForPath } from '@/lib/admin-rbac/sections'

const ids = (id: HubId) => HUBS[id].tabs.map((t) => t.id)
const all = () => ({ canView: () => true, canEdit: () => true })
const only = (...keys: string[]) => ({ canView: (k: string) => keys.includes(k) })

describe('hub tab lists and order', () => {
  it.each([
    ['companies', ['companies', 'client-requirements', 'client-groups', 'logo-manager']],
    ['discipline', ['overview', 'cases']],
    ['training', ['curricula', 'onboarding', 'refreshers', 'compliance', 'analytics', 'office-staff']],
    ['manhour-checks', ['biometrics', 'manpower-deviation', 'single-post-recon']],
    ['dmc-dar', ['dmc', 'dmc-unsigned', 'dar']],
  ] as const)('%s', (hub, expected) => {
    expect(ids(hub)).toEqual(expected)
  })

  it('every tab names a section it requires, matching its own page section', () => {
    for (const hub of HUB_IDS) for (const t of HUBS[hub].tabs) expect(t.requires, t.href).toContain(sectionKeyForPath(t.href))
  })
})

describe('active tab per path (exact: detail pages and sibling pages show no strip)', () => {
  const tab = (hub: HubId, p: string) => hubTabForPath(HUBS[hub].tabs, p)?.id
  it('resolves each tab page, and Crosscheck Trends as part of Biometrics Audit', () => {
    for (const hub of HUB_IDS) for (const t of HUBS[hub].tabs) expect(tab(hub, t.href)).toBe(t.id)
    expect(tab('manhour-checks', '/dashboard/admin/manhour/crosscheck-trends')).toBe('biometrics')
  })
  it('is absent on detail pages, on the other manhour hub, and on Document Archive', () => {
    expect(tab('dmc-dar', '/dashboard/admin/manhour/dmc/d1/p1')).toBeUndefined()
    expect(tab('manhour-checks', '/dashboard/admin/manhour/biometrics/b1')).toBeUndefined()
    for (const p of ['/dashboard/admin/manhour/dmc', '/dashboard/admin/manhour/dar', '/dashboard/admin/manhour/archive']) expect(tab('manhour-checks', p)).toBeUndefined()
    for (const p of ['/dashboard/admin/manhour/biometrics', '/dashboard/admin/manhour/manpower-deviation', '/dashboard/admin/manhour/single-post-recon', '/dashboard/admin/manhour/archive']) expect(tab('dmc-dar', p)).toBeUndefined()
    expect(tab('companies', '/dashboard/admin/clients/companies/import')).toBeUndefined()
  })
})

describe('effective access per tab', () => {
  const open = (hub: HubId, can: Parameters<typeof visibleHubTabs>[1]) => visibleHubTabs(HUBS[hub].tabs, can).map((t) => t.id)
  it('a read-only Clients viewer does not get the Logo Manager tab; an editor does', () => {
    expect(open('companies', { canView: () => true, canEdit: () => false })).toEqual(['companies', 'client-requirements', 'client-groups'])
    expect(open('companies', all())).toEqual(['companies', 'client-requirements', 'client-groups', 'logo-manager'])
  })
  it('DAR without DMC shows DAR only; DMC needs the manhour layout gate too', () => {
    expect(open('dmc-dar', only('manhour'))).toEqual(['dar'])
    expect(open('dmc-dar', only('manhour', 'manhour-dmc'))).toEqual(['dmc', 'dmc-unsigned', 'dar'])
    expect(open('dmc-dar', only('manhour-dmc'))).toEqual([])
  })
  it('a viewer with no access gets no tabs, and a section-less viewer sees only what their section opens', () => {
    for (const hub of HUB_IDS) expect(open(hub, only())).toEqual([])
    expect(open('training', only('training'))).toHaveLength(6)
    expect(open('discipline', only('discipline'))).toEqual(['overview', 'cases'])
    expect(hubTabOpenable(HUBS['dmc-dar'].tabs[0], only())).toBe(false)
  })
})

describe('sidebar entry per hub', () => {
  const links = NAV_SECTIONS.flatMap((s) => s.entries).flatMap((e) => (isGroup(e) ? e.items : [e])) as NavLink[]
  for (const hub of HUB_IDS) {
    it(`${hub}: exactly one visible entry, lights on every tab path (and subpaths), every page that lost its sidebar row is a Cmd-K jump`, () => {
      const rows = links.filter((l) => l.hub === hub)
      expect(rows).toHaveLength(1)
      const row = rows[0]
      expect(row.paletteOnly).toBeUndefined()
      expect(row.href).toBe(HUBS[hub].tabs[0].href)
      for (const p of hubPaths(hub)) expect(isNavLinkActive(p, row), p).toBe(true)
      for (const t of HUBS[hub].tabs) {
        const jump = links.find((l) => l.href === t.href && l.paletteOnly)
        if (t.crumb && t.href !== row.href) expect(jump, t.href).toBeDefined()
      }
    })
  }
})

describe('removed sidebar rows stay reachable', () => {
  it('every tab that lost its row keeps its href pinnable and in Cmd-K, and its breadcrumb name', async () => {
    const { ADMIN_PAGES } = await import('@/lib/cmdk/pages')
    const { navLabelFor } = await import('@/lib/nav/breadcrumbs/labels')
    const hrefs = new Set(ADMIN_PAGES.map((p) => p.href))
    for (const hub of HUB_IDS) {
      for (const t of HUBS[hub].tabs) {
        if (!t.crumb) continue // a lens that never had a sidebar row
        expect(hrefs.has(t.href), t.href).toBe(true)
        expect(navLabelFor(t.href), t.href).toBe(t.crumb)
      }
    }
    expect(hrefs.has('/dashboard/supervisors-portal/guide')).toBe(true)
  })
  it('the first tab of each hub keeps its old Cmd-K label', async () => {
    const { ADMIN_PAGES } = await import('@/lib/cmdk/pages')
    const label = (h: string) => ADMIN_PAGES.find((p) => p.href === h)?.label
    expect(label('/dashboard/admin/manhour/dmc')).toBe('DMC')
    expect(label('/dashboard/admin/discipline-cases/overview')).toBe('Discipline Dashboard')
    expect(label('/dashboard/admin/manhour/biometrics')).toBe('Biometrics Audit')
    expect(label('/dashboard/admin/clients/companies')).toBe('Companies')
  })
})
