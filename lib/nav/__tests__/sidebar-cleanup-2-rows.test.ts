import { describe, it, expect } from 'vitest'
import { NAV_SECTIONS, isGroup, allNavLinks, type NavGroupDef } from '@/lib/nav/admin-nav'
import { isNavLinkActive } from '@/lib/nav/active'
import { isGroupVisible, isLinkVisible, visibleNavLinks, type NavViewer } from '@/lib/nav/visibility'

const STATS = '/dashboard/admin/deployment/statistics/discipline'
const AWOL = '/dashboard/admin/human-resources/experience/awol-90d'
const PROMO = '/dashboard/admin/materials/promotion-order'
const SIGNATORIES = '/dashboard/admin/settings/promotion-order'

const viewer = (over: Partial<NavViewer> = {}): NavViewer => ({
  roles: [], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false, ...over,
})
const admin = (over: Partial<NavViewer> = {}) => viewer({ roles: ['admin'], isAdmin: true, canView: () => true, ...over })
const onlySection = (...keys: string[]) => admin({ canView: (k) => keys.includes(k) })

const group = (label: string): NavGroupDef => {
  const g = NAV_SECTIONS.flatMap((s) => s.entries).find((e): e is NavGroupDef => isGroup(e) && e.label === label)
  if (!g) throw new Error(`no group ${label}`)
  return g
}
const link = (label: string) => {
  const l = allNavLinks().find((x) => x.label === label)
  if (!l) throw new Error(`no link ${label}`)
  return l
}
/** Sidebar rows of a group this viewer sees ([] when the group itself is hidden). */
const rows = (label: string, v: NavViewer) => {
  const g = group(label)
  return isGroupVisible(g, v) ? g.items.filter((l) => isLinkVisible(l, v)).map((l) => l.label) : []
}

describe('sidebar clean-up 2: Discipline + Materials rows (owner 2026-11-11)', () => {
  it('group contents, in order (sidebar and palette-only rows)', () => {
    expect(group('Discipline').items.map((l) => l.label)).toEqual([
      'Discipline', 'Discipline Cases', 'Discipline Statistics', 'AWOL 90-Day List',
    ])
    expect(group('Materials').items.map((l) => l.label)).toEqual(['Duty Detail Order', 'Promotion Order'])
    expect(link('Discipline Statistics').href).toBe(STATS)
    expect(link('AWOL 90-Day List').href).toBe(AWOL)
    expect(link('Promotion Order').href).toBe(PROMO)
  })

  it('exactly one row lights per moved page', () => {
    expect(isNavLinkActive(STATS, link('Discipline Statistics'))).toBe(true)
    expect(isNavLinkActive(STATS, link('Deployment Statistics'))).toBe(false)
    expect(isNavLinkActive(AWOL, link('AWOL 90-Day List'))).toBe(true)
    expect(isNavLinkActive(AWOL, link('Experience'))).toBe(false)
    expect(isNavLinkActive(PROMO, link('Promotion Order'))).toBe(true)
    expect(isNavLinkActive(SIGNATORIES, link('Promotion Order'))).toBe(true)
    expect(isNavLinkActive(SIGNATORIES, link('App Settings'))).toBe(false)
  })

  it('the old parent rows still light on their other pages', () => {
    expect(isNavLinkActive('/dashboard/admin/human-resources/experience/awards', link('Experience'))).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/deployment/statistics/kpis', link('Deployment Statistics'))).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/settings', link('App Settings'))).toBe(true)
  })

  it('group highlight paths cover the new pages', () => {
    expect(group('Discipline').paths).toEqual(expect.arrayContaining([STATS, AWOL]))
    expect(group('Materials').paths).toEqual(expect.arrayContaining([PROMO, SIGNATORIES]))
  })

  it('Discipline group: a restricted admin sees exactly the rows they can open', () => {
    expect(rows('Discipline', onlySection('deployment'))).toEqual(['Discipline Statistics'])
    expect(rows('Discipline', onlySection('human-resources'))).toEqual(['AWOL 90-Day List'])
    expect(rows('Discipline', onlySection('discipline'))).toEqual(['Discipline'])
    expect(rows('Discipline', admin())).toEqual(['Discipline', 'Discipline Statistics', 'AWOL 90-Day List'])
  })

  it('Discipline group hides when the admin can open none of its pages', () => {
    expect(rows('Discipline', onlySection('materials', 'accounting'))).toEqual([])
    expect(isGroupVisible(group('Discipline'), onlySection('materials'))).toBe(false)
  })

  it('Materials group: both rows need materials, Promotion Order also Clients or Human Resources', () => {
    expect(rows('Materials', onlySection('deployment'))).toEqual([])
    expect(isGroupVisible(group('Materials'), onlySection('deployment'))).toBe(false)
    expect(rows('Materials', onlySection('materials'))).toEqual(['Duty Detail Order'])
    expect(rows('Materials', onlySection('materials', 'clients'))).toEqual(['Duty Detail Order', 'Promotion Order'])
    expect(rows('Materials', admin())).toEqual(['Duty Detail Order', 'Promotion Order'])
  })

  it('non-admins see neither group', () => {
    const seen = visibleNavLinks(viewer()).map((x) => x.link.label)
    for (const l of ['Discipline Statistics', 'AWOL 90-Day List', 'Promotion Order']) expect(seen).not.toContain(l)
  })

  it('Cmd-K lists each moved page once', () => {
    const hrefs = visibleNavLinks(admin(), { palette: true }).map((x) => x.link.href)
    for (const h of [STATS, AWOL, PROMO, SIGNATORIES]) expect(hrefs.filter((x) => x === h)).toHaveLength(1)
  })

  it('Supervisor Accessibility archive: a Cmd-K jump under Management, never a sidebar row, gated by reports-admin', () => {
    const ARCHIVE = '/dashboard/admin/reports/supervisor-accessibility'
    const l = link('Supervisor Accessibility (archive)')
    expect(l.href).toBe(ARCHIVE)
    expect(group('Management').items).toContain(l)
    expect(visibleNavLinks(admin()).map((x) => x.link.href)).not.toContain(ARCHIVE)
    expect(visibleNavLinks(admin(), { palette: true }).map((x) => x.link.href).filter((h) => h === ARCHIVE)).toHaveLength(1)
    expect(visibleNavLinks(onlySection('deployment'), { palette: true }).map((x) => x.link.href)).not.toContain(ARCHIVE)
    expect(visibleNavLinks(onlySection('reports-admin'), { palette: true }).map((x) => x.link.href)).toContain(ARCHIVE)
  })
})
