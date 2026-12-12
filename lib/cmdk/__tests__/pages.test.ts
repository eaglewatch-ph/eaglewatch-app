// lib/cmdk/__tests__/pages.test.ts
import { describe, it, expect } from 'vitest'
import { ADMIN_PAGES, pagesForViewer, pagesForNav } from '../pages'
import { pageMatches, pageMeta } from '../match'
import { allNavLinks, NAV_FOOTER } from '@/lib/nav/admin-nav'
import type { NavViewer } from '@/lib/nav/visibility'
import type { PalettePage } from '../types'

describe('ADMIN_PAGES', () => {
  it('has at least 20 entries', () => {
    expect(ADMIN_PAGES.length).toBeGreaterThanOrEqual(20)
  })

  it('each entry has a non-empty label + href', () => {
    for (const p of ADMIN_PAGES) {
      expect(p.label.length).toBeGreaterThan(0)
      expect(p.href.startsWith('/')).toBe(true)
    }
  })

  it('sectionKey resolves to a known admin section for most pages', () => {
    const withSection = ADMIN_PAGES.filter((p) => p.sectionKey !== null)
    expect(withSection.length).toBeGreaterThan(ADMIN_PAGES.length / 2)
  })
})

describe('ADMIN_PAGES derived from the nav config', () => {
  // Sidebar ⊆ palette is pinned by rendering, in components/nav/__tests__/Sidebar.test.tsx.
  it('has no duplicate hrefs or labels', () => {
    const hrefs = ADMIN_PAGES.map((p) => p.href)
    const labels = ADMIN_PAGES.map((p) => p.label.toLowerCase())
    expect(hrefs.length).toBe(new Set(hrefs).size)
    expect(labels.length).toBe(new Set(labels).size)
  })

  it('keywords are lowercase (pageMatches lowercases only the query)', () => {
    for (const p of ADMIN_PAGES) for (const k of p.keywords ?? []) expect(k).toBe(k.toLowerCase())
  })

  it('every nav link is a page unless it opts out, and opting out never drops an href', () => {
    const hrefs = new Set(ADMIN_PAGES.map((p) => p.href))
    for (const link of allNavLinks()) expect(hrefs.has(link.href)).toBe(true)
  })

  it('carries palette-only jumps and the palette label overrides', () => {
    const byHref = new Map(ADMIN_PAGES.map((p) => [p.href, p.label]))
    expect(byHref.get('/dashboard/admin/deployment/guard-movement/tracker')).toBe('Out Guards')
    expect(byHref.get('/dashboard/admin/manhour')).toBe('Manhour Overview')
    expect(byHref.get('/dashboard/admin')).toBe('Admin dashboard')
  })
})

describe('pagesForViewer', () => {
  const page = (over: Partial<PalettePage>): PalettePage => ({ label: 'x', href: '/x', sectionKey: null, ...over })
  const viewer = { canView: () => true, isSuperAdmin: false, arrivalEnabled: false, guideVisible: false }

  it('hides super-admin-only pages from other admins', () => {
    const p = page({ superAdminOnly: true })
    expect(pagesForViewer([p], viewer)).toEqual([])
    expect(pagesForViewer([p], { ...viewer, isSuperAdmin: true })).toEqual([p])
  })

  it('hides arrival pages while the kill-switch is off', () => {
    const p = page({ requiresArrival: true })
    expect(pagesForViewer([p], viewer)).toEqual([])
    expect(pagesForViewer([p], { ...viewer, arrivalEnabled: true })).toEqual([p])
  })

  it('hides Guard Guide pages until the viewer can reach the guide', () => {
    const p = page({ requiresGuide: true })
    expect(pagesForViewer([p], viewer)).toEqual([])
    expect(pagesForViewer([p], { ...viewer, guideVisible: true })).toEqual([p])
  })

  it('hides guard-only pages from the admin palette (the page bounces every non-guard)', () => {
    const p = page({ guardOnly: true })
    expect(pagesForViewer([p], viewer)).toEqual([])
    expect(pagesForViewer([page({ href: '/o' })], viewer)).toHaveLength(1)
    const manpower = ADMIN_PAGES.find((x) => x.href === '/dashboard/reports/guard/manpower')!
    expect(manpower.guardOnly).toBe(true)
    expect(pagesForViewer(ADMIN_PAGES, { ...viewer, canView: () => true, isSuperAdmin: true, arrivalEnabled: true, guideVisible: true }).map((x) => x.href))
      .not.toContain('/dashboard/reports/guard/manpower')
  })

  it('applies section RBAC only to pages with a section key', () => {
    const gated = page({ href: '/g', sectionKey: 'deployment' })
    const open = page({ href: '/o' })
    expect(pagesForViewer([gated, open], { ...viewer, canView: () => false })).toEqual([open])
  })

  it('the real registry gates Trash and both arrival pages', () => {
    const hidden = ADMIN_PAGES.filter((p) => !pagesForViewer([p], viewer).length).map((p) => p.label)
    expect(hidden).toEqual(expect.arrayContaining(['Trash', 'Sound-off Duplicates', 'Arrival Sound-Off', 'Confirm Arrival']))
  })
})

describe('pageMatches', () => {
  const augmentation = ADMIN_PAGES.find((p) => p.label === 'Augmentation')!

  it('matches the label case-insensitively', () => {
    expect(pageMatches(augmentation, 'AUGMENT')).toBe(true)
  })

  it('matches a keyword (the old name stays searchable)', () => {
    expect(pageMatches(augmentation, 'Daily Reports')).toBe(true)
  })

  it('matches everything on an empty query and nothing on a miss', () => {
    expect(pageMatches(augmentation, '  ')).toBe(true)
    expect(pageMatches(augmentation, 'zzz')).toBe(false)
  })
})

describe('page groups', () => {
  const page = (label: string) => ADMIN_PAGES.find((p) => p.label === label)!

  it('tags each page with its sidebar group, or its section heading when top-level', () => {
    expect(page('Deployment Statistics').group).toBe('Deployment')
    expect(page('Out Guards').group).toBe('Deployment')
    expect(page('Kiosk station').group).toBe('Training')
    expect(page('Website Leads').group).toBe('Headquarters')
    expect(page('Audit Log').group).toBe('Admin')
    expect(page('Inbox').group).toBeUndefined()
    expect(page('Settings').group).toBeUndefined()
  })

  it('matches on the group, and on group-then-label', () => {
    expect(pageMatches(page('Deployment Statistics'), 'deployment')).toBe(true)
    expect(pageMatches(page('DAR'), 'manhour dar')).toBe(true)
    expect(pageMatches(page('Deployment Statistics'), 'manhour')).toBe(false)
  })

  it('shows the group beside a result unless the label already leads with it', () => {
    expect(pageMeta(page('Out Guards'))).toBe('Deployment')
    // 'Deployment Statistics' already leads with its group, so the group is not repeated.
    expect(pageMeta(page('Deployment Statistics'))).toBeUndefined()
    expect(pageMeta(page('Manhour Overview'))).toBeUndefined()
    expect(pageMeta(page('Guard Home'))).toBeUndefined()
    expect(pageMeta(page('Inbox'))).toBeUndefined()
  })
})

describe('Deployment sidebar labels', () => {
  const page = (label: string) => ADMIN_PAGES.find((p) => p.label === label)!

  it('Statistics is "Deployment Statistics" and still found by "statistics"', () => {
    expect(ADMIN_PAGES.find((p) => p.label === 'Statistics')).toBeUndefined()
    expect(page('Deployment Statistics').href).toBe('/dashboard/admin/deployment/statistics')
    expect(pageMatches(page('Deployment Statistics'), 'statistics')).toBe(true)
  })

  it('Accessibility keeps its label and carries the "15-day profile updates" hint as search terms', () => {
    const a = page('Accessibility')
    expect(a.href).toBe('/dashboard/admin/deployment/accessibility')
    expect(pageMatches(a, '15-day profile updates')).toBe(true)
  })

  it('the retired Supervisor Accessibility page is gone', () => {
    expect(ADMIN_PAGES.find((p) => p.label === 'Supervisor Accessibility')).toBeUndefined()
    expect(ADMIN_PAGES.some((p) => p.href.startsWith('/dashboard/reports/supervisor'))).toBe(false)
  })
})

describe('admin palette output is pinned', () => {
  it('admin pagesForViewer output is unchanged (snapshot of hrefs)', () => {
    const superAdmin = pagesForViewer(ADMIN_PAGES, { canView: () => true, isSuperAdmin: true, arrivalEnabled: true, guideVisible: true })
    expect(superAdmin.map((p) => p.href)).toMatchSnapshot()
    const classified = pagesForViewer(ADMIN_PAGES, { canView: (k) => k === 'deployment', isSuperAdmin: false, arrivalEnabled: true, guideVisible: true })
    expect(classified.map((p) => p.href)).toMatchSnapshot()
  })
})

describe('pagesForNav', () => {
  it('carries labels, groups and keywords like buildPages', () => {
    const pages = pagesForNav({ roles: ['sa'], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false })
    const payroll = pages.find((p) => p.href === '/dashboard/reports/securityassistant/payroll')
    expect(payroll).toMatchObject({ label: 'SA Payroll', group: 'Security Assistant' })
    expect(pages.find((p) => p.href.includes('mcdonalds'))?.keywords).toEqual(['mcdo', 'mcdonalds'])
    expect(pages.at(-1)?.href).toBe('/dashboard/settings')
  })

  it('lists one guide row per sa-only / supervisor-only / sa+supervisor viewer under their own group label, and none while the switch is off', () => {
    const GUIDE = '/dashboard/reports/guard/guide'
    const SUP = `${GUIDE}#for-supervisors`
    const cases = [
      [['sa'], 'SA Guide', 'Security Assistant'],
      [['supervisor'], 'Supervisor Guide', 'Supervisor'],
      // Same href in both groups: the palette keeps the first (Supervisor) row, no duplicate.
      [['sa', 'supervisor'], 'Supervisor Guide', 'Supervisor'],
    ] as const
    for (const [roles, label, group] of cases) {
      const v: NavViewer = { roles: [...roles], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false }
      const hits = pagesForNav(v).filter((p) => p.href.split('#')[0] === GUIDE)
      expect(hits).toHaveLength(1)
      expect(hits[0]).toMatchObject({ label, group, href: SUP, requiresGuide: true })
      expect(hits[0].keywords).toContain('guide')
      expect(pagesForNav({ ...v, guideVisible: false }).some((p) => p.href.split('#')[0] === GUIDE)).toBe(false)
    }
  })

  it('a guard gets the Guard Guide only; an admin gets the Guard and Supervisor guide rows (SA Guide shares the Supervisor href)', () => {
    const GUIDE = '/dashboard/reports/guard/guide'
    const base: NavViewer = { roles: ['guard'], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false }
    expect(pagesForNav(base).filter((p) => p.href.startsWith(GUIDE)).map((p) => [p.label, p.href])).toEqual([['Guard Guide', GUIDE]])
    const adminV: NavViewer = { ...base, roles: ['admin'], isAdmin: true, canView: () => true }
    expect(pagesForNav(adminV).filter((p) => p.href.startsWith(GUIDE)).map((p) => p.label)).toEqual(['Guard Guide', 'Supervisor Guide'])
  })

  // The real footer is only Settings, so synthetic gated footer links are spliced
  // into the live NAV_FOOTER (restored in finally), as visibility.test.ts does.
  it('runs the footer through the same visibility predicate (adminOnly / superAdminOnly / requiresArrival)', () => {
    const extras = [
      { label: 'Footer Admin', href: '/dashboard/footer-admin', adminOnly: true },
      { label: 'Footer Super', href: '/dashboard/footer-super', superAdminOnly: true },
      { label: 'Footer Arrival', href: '/dashboard/footer-arrival', requiresArrival: true },
    ]
    NAV_FOOTER.push(...extras)
    try {
      const guard: NavViewer = { roles: ['guard'], isAdmin: false, isSuperAdmin: false, arrivalEnabled: false, guideVisible: false, canView: () => false }
      const hrefs = pagesForNav(guard).map((p) => p.href)
      expect(hrefs).toContain('/dashboard/settings')
      expect(hrefs).not.toContain('/dashboard/footer-admin')
      expect(hrefs).not.toContain('/dashboard/footer-super')
      expect(hrefs).not.toContain('/dashboard/footer-arrival')
      // and they do show for a viewer who is allowed them
      const allowed = pagesForNav({ ...guard, isAdmin: true, isSuperAdmin: true, arrivalEnabled: true }).map((p) => p.href)
      expect(allowed).toEqual(expect.arrayContaining([
        '/dashboard/footer-admin', '/dashboard/footer-super', '/dashboard/footer-arrival',
      ]))
    } finally {
      for (const e of extras) NAV_FOOTER.splice(NAV_FOOTER.indexOf(e), 1)
    }
  })
})
