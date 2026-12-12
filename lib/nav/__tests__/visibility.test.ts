import { describe, it, expect } from 'vitest'
import { NAV_SECTIONS, allNavLinks, type NavGroupDef, type NavLink, type NavSection } from '@/lib/nav/admin-nav'
import {
  isLinkVisible, isGroupVisible, groupPaths, isSectionVisible, visibleNavLinks, type NavViewer,
} from '../visibility'

const viewer = (over: Partial<NavViewer> = {}): NavViewer => ({
  roles: [], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false, ...over,
})
const admin = (over: Partial<NavViewer> = {}) => viewer({ roles: ['admin'], isAdmin: true, canView: () => true, ...over })
const link = (over: Partial<NavLink> = {}): NavLink => ({ label: 'L', href: '/dashboard/x', ...over })

describe('isLinkVisible', () => {
  it('paletteOnly hides from the sidebar, shows in the palette', () => {
    expect(isLinkVisible(link({ paletteOnly: true }), admin())).toBe(false)
    expect(isLinkVisible(link({ paletteOnly: true }), admin(), { palette: true })).toBe(true)
  })
  it('palette:false shows in the sidebar, hides from the palette', () => {
    expect(isLinkVisible(link({ palette: false }), admin())).toBe(true)
    expect(isLinkVisible(link({ palette: false }), admin(), { palette: true })).toBe(false)
  })
  it('adminOnly / superAdminOnly / requiresArrival', () => {
    expect(isLinkVisible(link({ adminOnly: true }), viewer())).toBe(false)
    expect(isLinkVisible(link({ adminOnly: true }), admin())).toBe(true)
    expect(isLinkVisible(link({ superAdminOnly: true }), admin())).toBe(false)
    expect(isLinkVisible(link({ superAdminOnly: true }), admin({ isSuperAdmin: true }))).toBe(true)
    expect(isLinkVisible(link({ requiresArrival: true }), admin({ arrivalEnabled: false }))).toBe(false)
  })
  it('requiresGuide: follows guideVisible (the switch, or the admin tier)', () => {
    expect(isLinkVisible(link({ requiresGuide: true }), viewer({ guideVisible: false }))).toBe(false)
    expect(isLinkVisible(link({ requiresGuide: true }), viewer({ guideVisible: true }))).toBe(true)
    expect(isLinkVisible(link({ requiresGuide: true }), admin({ guideVisible: false }))).toBe(false)
    expect(isLinkVisible(link({ requiresGuide: true }), admin())).toBe(true)
  })
  it('guardOnly: only a viewer holding the guard role, never an admin without it (admins reach the page through the guard home preview, not the nav)', () => {
    expect(isLinkVisible(link({ guardOnly: true }), viewer({ roles: ['guard'] }))).toBe(true)
    expect(isLinkVisible(link({ guardOnly: true }), viewer({ roles: ['guard'] }), { palette: true })).toBe(true)
    expect(isLinkVisible(link({ guardOnly: true }), admin())).toBe(false)
    expect(isLinkVisible(link({ guardOnly: true }), admin(), { palette: true })).toBe(false)
    expect(isLinkVisible(link({ guardOnly: true }), viewer({ roles: ['sa'] }))).toBe(false)
  })
  it('palette: the Unsigned DMC jump needs the manhour layout gate too (Clients + manhour-dmc without manhour sees the group but would bounce on the page)', () => {
    const jump = allNavLinks().find((l) => l.href === '/dashboard/admin/manhour/dmc/unsigned' && l.paletteOnly)!
    const can = (...keys: string[]) => admin({ canView: (k) => keys.includes(k) })
    expect(isLinkVisible(jump, can('clients', 'manhour-dmc'), { palette: true })).toBe(false)
    expect(isLinkVisible(jump, can('manhour', 'manhour-dmc'), { palette: true })).toBe(true)
  })
  it('gated: visible when ANY gateHref section is viewable; no section = visible', () => {
    const gated = link({ gated: true, href: '/dashboard/admin/deployment/guard-movement',
      gateHrefs: ['/dashboard/admin/deployment/guard-movement', '/dashboard/admin/manhour/dar'] })
    expect(isLinkVisible(gated, admin({ canView: (k) => k === 'manhour' }))).toBe(true)
    expect(isLinkVisible(gated, admin({ canView: () => false }))).toBe(false)
    expect(isLinkVisible(link({ gated: true, href: '/dashboard/settings' }), viewer())).toBe(true)
  })
})

describe('isLinkVisible — hub rows in the palette', () => {
  const dmc = allNavLinks().find((l) => l.hub === 'dmc-dar')!
  // manhour viewable, manhour-dmc barred (restrictedManhourOnly): can open DAR but not DMC.
  const noDmc = admin({ canView: (k) => k !== 'manhour-dmc' })
  it('the sidebar shows the DMC & DAR entry through DAR, the palette does not list a DMC page they cannot open', () => {
    expect(isLinkVisible(dmc, noDmc)).toBe(true)
    expect(isLinkVisible(dmc, noDmc, { palette: true })).toBe(false)
  })
  it('a viewer who can open DMC gets it in both', () => {
    expect(isLinkVisible(dmc, admin())).toBe(true)
    expect(isLinkVisible(dmc, admin(), { palette: true })).toBe(true)
  })
})

describe('isLinkVisible — ungated links under a section key', () => {
  // SA Payroll Approval shape: no gated flag, but the path resolves to a section (reports-admin).
  const ungated = link({ href: '/dashboard/reports/admin/sa-payroll' })
  it('hides for an admin without view access to the section', () => {
    expect(isLinkVisible(ungated, admin({ canView: () => false }))).toBe(false)
    expect(isLinkVisible(ungated, admin({ canView: () => false }), { palette: true })).toBe(false)
  })
  it('shows for an admin who can view the section', () => {
    expect(isLinkVisible(ungated, admin({ canView: (k) => k === 'reports-admin' }))).toBe(true)
  })
  it('still shows for a non-admin (authorised by role, canView is always false)', () => {
    expect(isLinkVisible(ungated, viewer({ roles: ['sa'] }))).toBe(true)
  })
  it('an ungated link with no section stays visible to an admin', () => {
    expect(isLinkVisible(link({ href: '/dashboard/settings' }), admin({ canView: () => false }))).toBe(true)
  })
})

describe('groups and sections', () => {
  const guardGroup: NavGroupDef = {
    kind: 'group', label: 'Guard', dotColor: 'x', roles: ['guard'], ungated: true,
    paths: ['/dashboard/reports/guard', '/dashboard/reports/guard/arrival'],
    items: [link({ href: '/dashboard/reports/guard' }), link({ href: '/dashboard/reports/guard/arrival', requiresArrival: true })],
  }
  it('group roles admit the role or any admin', () => {
    expect(isGroupVisible(guardGroup, viewer({ roles: ['guard'] }))).toBe(true)
    expect(isGroupVisible(guardGroup, viewer({ roles: ['sa'] }))).toBe(false)
    expect(isGroupVisible(guardGroup, admin())).toBe(true)
  })
  describe('a role-holder group gated by section (the Security Assistant shape)', () => {
    const saGroup: NavGroupDef = {
      kind: 'group', label: 'SA', dotColor: 'x', roles: ['sa'],
      paths: ['/dashboard/reports/securityassistant', '/dashboard/reports/securityassistant/uir'],
      gatePaths: ['/dashboard/reports/securityassistant'],
      items: [link({ href: '/dashboard/reports/securityassistant' })],
    }
    const onlySa = (k: string) => k === 'reports-sa'
    it('an sa non-admin sees it: the role authorises, not a classification', () => {
      expect(isGroupVisible(saGroup, viewer({ roles: ['sa'] }))).toBe(true)
    })
    it('a non-admin without the role never sees it', () => {
      expect(isGroupVisible(saGroup, viewer({ roles: ['guard'] }))).toBe(false)
    })
    it('a plain admin barred from the section loses it', () => {
      expect(isGroupVisible(saGroup, admin({ canView: () => false }))).toBe(false)
    })
    it('an admin who can view the section keeps it', () => {
      expect(isGroupVisible(saGroup, admin({ canView: onlySa }))).toBe(true)
    })
    it('an sa + admin passes through canView (canSeeSectionLink answers true for them)', () => {
      expect(isGroupVisible(saGroup, admin({ roles: ['admin', 'sa'], canView: onlySa }))).toBe(true)
    })
    it('ungated still wins over everything', () => {
      expect(isGroupVisible({ ...saGroup, ungated: true }, admin({ canView: () => false }))).toBe(true)
    })
  })
  it('arrival paths drop out of groupPaths with the kill-switch', () => {
    expect(groupPaths(guardGroup, viewer({ roles: ['guard'], arrivalEnabled: false }))).toEqual(['/dashboard/reports/guard'])
  })
  it('a gated group needs one viewable gate path', () => {
    const g: NavGroupDef = { ...guardGroup, roles: undefined, ungated: false, gatePaths: ['/dashboard/admin/manhour/dar'] }
    expect(isGroupVisible(g, admin({ canView: () => false }))).toBe(false)
    expect(isGroupVisible(g, admin({ canView: (k) => k === 'manhour' }))).toBe(true)
  })
  it('section audiences', () => {
    const s = (audience: NavSection['audience'], entries: NavSection['entries'] = []): NavSection => ({ audience, entries })
    expect(isSectionVisible(s('everyone'), viewer())).toBe(true)
    expect(isSectionVisible(s('admin'), viewer())).toBe(false)
    expect(isSectionVisible(s('admin'), admin())).toBe(true)
    expect(isSectionVisible(s('field', [guardGroup]), viewer({ roles: ['guard'] }))).toBe(true)
    expect(isSectionVisible(s('field', [guardGroup]), viewer({ roles: ['sa'] }))).toBe(false)
  })
})

describe('visibleNavLinks', () => {
  it('a guard gets the everyone links then the Guard group, with group labels', () => {
    const out = visibleNavLinks(viewer({ roles: ['guard'] }))
    expect(out.map((o) => o.link.label)).toEqual(['Inbox', 'My Training', 'My Documents', 'Home', 'Confirm Arrival', 'Sound-off History', 'Unusual Incident Report', 'SA Manpower', 'Guard Guide'])
    expect(out.find((o) => o.link.href === '/dashboard/reports/guard')?.group).toBe('Guard')
  })
  it('a guard whose Guard Guide switch is off does not get the Guard Guide link', () => {
    const out = visibleNavLinks(viewer({ roles: ['guard'], guideVisible: false }))
    expect(out.map((o) => o.link.label)).toEqual(['Inbox', 'My Training', 'My Documents', 'Home', 'Confirm Arrival', 'Sound-off History', 'Unusual Incident Report', 'SA Manpower'])
  })

  describe('Guide entry across viewers (sidebar and palette)', () => {
    const GUIDE = '/dashboard/reports/guard/guide'
    const SUP_HREF = `${GUIDE}#for-supervisors`
    // [group, label, href] per visible guide row.
    const guideRows = (v: NavViewer, palette: boolean) =>
      visibleNavLinks(v, { palette })
        .filter((o) => o.link.href.split('#')[0] === GUIDE)
        .map((o) => [o.group, o.link.label, o.link.href])
    it('an sa-only viewer gets SA Guide in the Security Assistant group, linking to the supervisors anchor, and no top-level Guard Guide', () => {
      for (const palette of [false, true]) {
        expect(guideRows(viewer({ roles: ['sa'] }), palette)).toEqual([['Security Assistant', 'SA Guide', SUP_HREF]])
      }
      expect(visibleNavLinks(viewer({ roles: ['sa'] })).map((o) => o.link.label)).not.toContain('Guard Guide')
    })
    it('a supervisor-only viewer gets Supervisor Guide in the Supervisor group (after Supervisors Portal)', () => {
      for (const palette of [false, true]) {
        expect(guideRows(viewer({ roles: ['supervisor'] }), palette)).toEqual([['Supervisor', 'Supervisor Guide', SUP_HREF]])
      }
      const sup = visibleNavLinks(viewer({ roles: ['supervisor'] })).filter((o) => o.group === 'Supervisor').map((o) => o.link.label)
      expect(sup).toEqual(['Supervisors Portal', 'Supervisor Guide'])
    })
    it('an sa+supervisor viewer sees both rows in the sidebar, but the palette lists one row (Supervisor Guide first)', () => {
      const v = viewer({ roles: ['sa', 'supervisor'] })
      expect(guideRows(v, false)).toEqual([['Supervisor', 'Supervisor Guide', SUP_HREF], ['Security Assistant', 'SA Guide', SUP_HREF]])
    })
    it('a guard gets only the Guard group item, with no supervisor anchor', () => {
      for (const palette of [false, true]) {
        expect(guideRows(viewer({ roles: ['guard'] }), palette)).toEqual([['Guard', 'Guard Guide', GUIDE]])
      }
    })
    it('guard+sa gets the Guard Guide and the SA Guide', () => {
      expect(guideRows(viewer({ roles: ['guard', 'sa'] }), false)).toEqual([['Guard', 'Guard Guide', GUIDE], ['Security Assistant', 'SA Guide', SUP_HREF]])
    })
    it('an admin sees the Guard, Supervisor and SA guide rows (the admin tier has guideVisible even with the switch off)', () => {
      expect(guideRows(admin(), false).map((r) => r[1])).toEqual(['Guard Guide', 'Supervisor Guide', 'SA Guide'])
    })
    it('nobody non-admin gets an entry while the switch is off', () => {
      for (const roles of [['sa'], ['supervisor'], ['sa', 'supervisor'], ['guard']] as const) {
        for (const palette of [false, true]) expect(guideRows(viewer({ roles: [...roles], guideVisible: false }), palette)).toHaveLength(0)
      }
    })
    it('the new rows do not change who sees their groups', () => {
      // An admin who cannot view reports-sa still loses the SA group (gatePaths), whatever the guide item says.
      const noSa = admin({ canView: (k) => k !== 'reports-sa' })
      expect(guideRows(noSa, false).map((r) => r[1])).not.toContain('SA Guide')
    })
  })

  // Sidebar / Cmd-K need no canShowGuideLink: isLinkVisible already hides an admin's unviewable href.
  it('an admin restricted from reports-guard does not get the Guard Guide link (sidebar or palette)', () => {
    const restricted = admin({ canView: (k) => k !== 'reports-guard' })
    for (const palette of [false, true]) {
      const labels = visibleNavLinks(restricted, { palette }).map((o) => o.link.label)
      expect(labels).not.toContain('Guard Guide')
    }
    expect(visibleNavLinks(admin()).map((o) => o.link.label)).toContain('Guard Guide')
  })

  // The real config has no paletteOnly link a non-admin can reach, so a synthetic
  // section is spliced into the live NAV_SECTIONS (restored in finally).
  it('palette: true lets an ungated paletteOnly link through for a non-admin, and drops palette:false', () => {
    const only = link({ label: 'Jump', href: '/dashboard/jump', paletteOnly: true })
    const hidden = link({ label: 'Hidden', href: '/dashboard/hidden', palette: false })
    const extra: NavSection = { audience: 'everyone', heading: 'Extra', entries: [only, hidden] }
    NAV_SECTIONS.push(extra)
    try {
      const v = viewer({ roles: ['guard'] })
      const sidebar = visibleNavLinks(v).map((o) => o.link.href)
      expect(sidebar).toContain('/dashboard/hidden')
      expect(sidebar).not.toContain('/dashboard/jump')
      const palette = visibleNavLinks(v, { palette: true })
      expect(palette.map((o) => o.link.href)).toContain('/dashboard/jump')
      expect(palette.map((o) => o.link.href)).not.toContain('/dashboard/hidden')
      expect(palette.find((o) => o.link.href === '/dashboard/jump')?.group).toBe('Extra')
    } finally {
      NAV_SECTIONS.splice(NAV_SECTIONS.indexOf(extra), 1)
    }
  })
})
