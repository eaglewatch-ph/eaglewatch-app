import { describe, it, expect } from 'vitest'
import { isGroupActive, isNavLinkActive } from '@/lib/nav/active'
import { visibleGroupDescriptors, visibleNavLinks, groupPaths, type NavViewer } from '@/lib/nav/visibility'
import { NAV_SECTIONS, isGroup, type NavGroupDef } from '@/lib/nav/admin-nav'

// Sidebar clean-up 2 (R1-B1): a page that moved to the Discipline group must light ONLY that group,
// not the group whose broad prefix it still sits under.
const STATS = '/dashboard/admin/deployment/statistics/discipline'
const AWOL = '/dashboard/admin/human-resources/experience/awol-90d'

const admin: NavViewer = {
  roles: ['admin'], isAdmin: true, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, sevenDayDecider: true, canView: () => true,
}
const lit = (pathname: string) =>
  visibleGroupDescriptors(admin).filter((g) => isGroupActive(pathname, g)).map((g) => g.label)

describe('group-level excludePaths (sidebar group highlight + auto-expand)', () => {
  it('Discipline Statistics lights Discipline only, not Deployment', () => {
    expect(lit(STATS)).toEqual(['Discipline'])
  })

  it('AWOL 90-Day List lights Discipline only, not Human Resources', () => {
    expect(lit(AWOL)).toEqual(['Discipline'])
  })

  // The URL sits under Security Assistant's prefix: without the exclusion two groups light for one page.
  it('7th-Day Approvals lights Management and its one row only', () => {
    const page = '/dashboard/reports/securityassistant/seven-day-approvals'
    expect(lit(page)).toEqual(['Management'])
    expect(visibleNavLinks(admin).filter(({ link }) => isNavLinkActive(page, link)).map(({ link }) => link.label)).toEqual(['7th-Day Approvals'])
  })

  it('the old groups still light on their other pages', () => {
    expect(lit('/dashboard/admin/deployment/statistics/kpis')).toEqual(['Deployment'])
    expect(lit('/dashboard/admin/deployment/statistics')).toEqual(['Deployment'])
    expect(lit('/dashboard/admin/human-resources/experience/awards')).toEqual(['Human Resources'])
  })

  it('the exclusion flows through the descriptor and the group definition', () => {
    const d = visibleGroupDescriptors(admin)
    expect(d.find((g) => g.label === 'Deployment')?.excludePaths).toEqual([STATS])
    expect(d.find((g) => g.label === 'Human Resources')?.excludePaths).toEqual([AWOL])
    const def = NAV_SECTIONS.flatMap((s) => s.entries).find((e): e is NavGroupDef => isGroup(e) && e.label === 'Deployment')!
    expect(def.paths).toEqual(groupPaths(def, admin))
  })

  it('"under" semantics: a sibling with the same leading text is not excluded', () => {
    const g = { paths: ['/a/stats'], excludePaths: ['/a/stats/disc'] }
    expect(isGroupActive('/a/stats/disc', g)).toBe(false)
    expect(isGroupActive('/a/stats/disc/x', g)).toBe(false)
    expect(isGroupActive('/a/stats/discipline', g)).toBe(true)
  })
})
