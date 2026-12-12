import { describe, it, expect } from 'vitest'
import { NAV_SECTIONS, isGroup, type NavLink } from '../admin-nav'
import { isNavLinkActive, isGroupActive } from '../active'
import { guideAudience, guideTitle } from '@/lib/guard-guide/audience'
import { isLinkVisible, linkExcludePrefixes, visibleGroupDescriptors, type NavViewer } from '../visibility'

const GUIDE = '/dashboard/supervisors-portal/guide'

function supervisorGroupItems(): NavLink[] {
  const group = NAV_SECTIONS.flatMap((s) => s.entries).filter(isGroup).find((g) => g.label === 'Supervisor')
  if (!group) throw new Error('Supervisor group not found')
  return group.items
}

describe('Portal Guide is a tab of the Supervisors Portal, not a sidebar row', () => {
  it('keeps a Cmd-K jump with the book icon, but no sidebar row', () => {
    const guide = supervisorGroupItems().find((i) => i.label === 'Portal Guide')
    expect(guide).toMatchObject({ href: GUIDE, icon: 'book-open', paletteOnly: true })
  })

  it('the one Supervisors Portal entry lights on the guide and on every other portal page', () => {
    const portal = supervisorGroupItems().find((i) => i.label === 'Supervisors Portal')!
    expect(isNavLinkActive(GUIDE, portal)).toBe(true)
    expect(isNavLinkActive('/dashboard/supervisors-portal', portal)).toBe(true)
    expect(isNavLinkActive('/dashboard/supervisors-portal/roster', portal)).toBe(true)
  })
})

describe('Supervisor menu', () => {
  it('no longer lists Accessibility (the Supervisor Accessibility feature is retired)', () => {
    const items = supervisorGroupItems()
    expect(items.map((i) => i.label)).toEqual(['Supervisors Portal', 'Supervisor Guide', 'Portal Guide'])
    expect(items.some((i) => i.href.startsWith('/dashboard/reports/supervisor'))).toBe(false)
  })
})

describe('isNavLinkActive excludePrefixes', () => {
  const link = { href: '/a', excludePrefixes: ['/a/x'] }
  it('stays unlit on an excluded sub-path and below it', () => {
    expect(isNavLinkActive('/a/x', link)).toBe(false)
    expect(isNavLinkActive('/a/x/y', link)).toBe(false)
  })
  it('does not swallow a sibling that merely shares the prefix text', () => {
    expect(isNavLinkActive('/a/xy', link)).toBe(true)
  })
})

describe('Supervisor Guide entry (same page as the Guard Guide, opened at the supervisors anchor)', () => {
  const GUARD_GUIDE = '/dashboard/reports/guard/guide'
  const group = () => NAV_SECTIONS.flatMap((s) => s.entries).filter(isGroup).filter((g) => g.label === 'Supervisor' || g.label === 'Security Assistant')

  it('a #fragment href lights on the guide page and its topics (usePathname never carries the fragment)', () => {
    const link = { href: `${GUARD_GUIDE}#for-supervisors` }
    expect(isNavLinkActive(GUARD_GUIDE, link)).toBe(true)
    expect(isNavLinkActive(`${GUARD_GUIDE}/awol`, link)).toBe(true)
    expect(isNavLinkActive('/dashboard/reports/guard', link)).toBe(false)
  })
  it('the raw group definitions still hold the guide path (the viewer rule, not the config, picks the one group)', () => {
    for (const g of group()) expect(isGroupActive(GUARD_GUIDE, g), g.label).toBe(true)
  })
})

// Issue #2018: the guide is one page that three groups link to. Only the guide row matching the viewer's guide audience
// (supervisor audience: the first Supervisor / SA group row; guard audience: the first row) and its group light on it. Simulates the Sidebar: renderLink's excludePrefixes + the group descriptors NavGroup/NavGroupMemory use.
describe('only one guide row lights on the guide pages (issue #2018)', () => {
  const GUARD_GUIDE = '/dashboard/reports/guard/guide'
  const viewer = (over: Partial<NavViewer>): NavViewer => ({
    roles: [], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false, ...over,
  })
  const admin = viewer({ roles: ['admin'], isAdmin: true, canView: () => true })

  /** 'Group > Row' for every sidebar row the viewer sees as current on this pathname. */
  const litRows = (v: NavViewer, pathname: string) =>
    NAV_SECTIONS.flatMap((s) => s.entries).filter(isGroup).flatMap((g) =>
      g.items
        .filter((l) => isLinkVisible(l, v) && l.requiresGuide)
        .filter((l) => isNavLinkActive(pathname, { ...l, excludePrefixes: linkExcludePrefixes(l, g.label, v) }))
        .map((l) => `${g.label} > ${l.label}`),
    )
  const litGroups = (v: NavViewer, pathname: string) =>
    visibleGroupDescriptors(v).filter((g) => isGroupActive(pathname, g)).map((g) => g.label)

  const cases: Array<[string, NavViewer, string, string]> = [
    ['guard + supervisor', viewer({ roles: ['guard', 'supervisor'] }), 'Supervisor > Supervisor Guide', 'Supervisor'],
    ['guard only', viewer({ roles: ['guard'] }), 'Guard > Guard Guide', 'Guard'],
    ['guard + sa', viewer({ roles: ['guard', 'sa'] }), 'Security Assistant > SA Guide', 'Security Assistant'],
    ['supervisor + sa', viewer({ roles: ['supervisor', 'sa'] }), 'Supervisor > Supervisor Guide', 'Supervisor'],
    ['sa only', viewer({ roles: ['sa'] }), 'Security Assistant > SA Guide', 'Security Assistant'],
    ['admin (sees every group)', admin, 'Supervisor > Supervisor Guide', 'Supervisor'],
  ]
  for (const [name, v, row, grp] of cases) {
    for (const pathname of [GUARD_GUIDE, `${GUARD_GUIDE}/awol`]) {
      it(`${name}: ${pathname} lights ${row} and the ${grp} group only`, () => {
        expect(litRows(v, pathname)).toEqual([row])
        expect(litGroups(v, pathname)).toEqual([grp])
      })
    }
  }

  it('a guide row elsewhere keeps its normal behaviour: other pages light their own group, guide rows stay dark', () => {
    expect(litRows(admin, '/dashboard/supervisors-portal')).toEqual([])
    expect(litGroups(admin, '/dashboard/supervisors-portal')).toEqual(['Supervisor'])
  })

  it('the lit row agrees with the page heading: the Guard row only under the guard audience', () => {
    for (const roles of [['guard', 'supervisor'], ['guard'], ['sa'], ['guard', 'sa'], ['supervisor', 'sa']] as const) {
      const lit = litRows(viewer({ roles: [...roles] }), GUARD_GUIDE)
      expect(lit.length, roles.join('+')).toBe(1)
      expect(lit[0].startsWith('Guard >'), roles.join('+')).toBe(guideTitle(guideAudience(roles)) === 'Guard Guide')
    }
  })

  it('with the guide switched off nothing changes: no guide row, no guide path on any group', () => {
    const off = viewer({ roles: ['guard', 'supervisor'], guideVisible: false })
    expect(litRows(off, GUARD_GUIDE)).toEqual([])
    expect(visibleGroupDescriptors(off).flatMap((g) => g.paths)).not.toContain(GUARD_GUIDE)
  })
})

describe('visibleGroupDescriptors on the guide path (what NavGroupMemory auto-opens)', () => {
  const GUARD_GUIDE = '/dashboard/reports/guard/guide'
  const v = (roles: NavViewer['roles'], isAdmin = false): NavViewer => ({
    roles, isAdmin, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => isAdmin,
  })
  const holders = (viewer: NavViewer) => visibleGroupDescriptors(viewer).filter((g) => g.paths.includes(GUARD_GUIDE)).map((g) => g.label)

  it('lists the guide path on the owner group only', () => {
    expect(holders(v(['guard', 'supervisor']))).toEqual(['Supervisor'])
    expect(holders(v(['guard']))).toEqual(['Guard'])
    expect(holders(v(['guard', 'sa']))).toEqual(['Security Assistant'])
    expect(holders(v(['supervisor', 'sa']))).toEqual(['Supervisor'])
    expect(holders(v(['sa']))).toEqual(['Security Assistant'])
    expect(holders(v(['admin'], true))).toEqual(['Supervisor'])
  })
})
