import { describe, it, expect } from 'vitest'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { isGroupVisible, isLinkVisible, visibleNavLinks, type NavViewer } from '@/lib/nav/visibility'
import { ADMIN_PAGES, pagesForViewer } from '@/lib/cmdk/pages'
import { filterCommandsByAccess } from '@/lib/cmdk/commands'
import { NAV_SECTIONS, isGroup, type NavGroupDef, type NavLink } from '@/lib/nav/admin-nav'

// Owner decision 2026-10-07: an admin who also holds the `sa` role passes the reports-sa VIEW gates.
// The sidebar and Cmd-K must agree, or that admin can open pages they have no link to. Real
// canViewSection / passesSectionView run here — no access mocks.
const access = (roles: string[]): AdminAccess => ({
  userId: 'u1', roles, isSuperAdmin: false, isDepartmentManager: false, isAdmin: roles.includes('admin'),
  isActive: true, classifications: ['deployment'] as AdminAccess['classifications'], managerClassifications: [],
  // the only classification is barred from both sections
  restrictions: new Set(['deployment:reports-sa:all', 'deployment:reports-admin:all']),
})
const SA_ADMIN = access(['admin', 'sa'])
const PLAIN_ADMIN = access(['admin'])

describe('canSeeSectionLink', () => {
  it('the two admins differ only on canViewSection’s answer: both barred', () => {
    expect(canViewSection(SA_ADMIN, 'reports-sa')).toBe(false)
    expect(canViewSection(PLAIN_ADMIN, 'reports-sa')).toBe(false)
  })
  it('sa + admin sees reports-sa links; a plain admin without view does not', () => {
    expect(canSeeSectionLink(SA_ADMIN, 'reports-sa')).toBe(true)
    expect(canSeeSectionLink(PLAIN_ADMIN, 'reports-sa')).toBe(false)
  })
  it('the exception is reports-sa only: sa never lifts another section', () => {
    expect(canSeeSectionLink(SA_ADMIN, 'reports-admin')).toBe(false)
  })
  it('no access (non-admin viewers) → false; a section the admin can view still shows', () => {
    expect(canSeeSectionLink(null, 'reports-sa')).toBe(false)
    expect(canSeeSectionLink(PLAIN_ADMIN, 'deployment')).toBe(true)
  })
})

describe('sidebar link visibility with the nav predicate', () => {
  const link: NavLink = { label: 'SA thing', href: '/dashboard/reports/securityassistant/critical-incident', gated: true }
  const viewer = (a: AdminAccess): NavViewer => ({
    roles: a.roles as NavViewer['roles'], isAdmin: true, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true,
    canView: (k) => canSeeSectionLink(a, k),
  })
  it('a gated reports-sa link shows for sa + admin and is hidden for a plain admin without view', () => {
    expect(isLinkVisible(link, viewer(SA_ADMIN))).toBe(true)
    expect(isLinkVisible(link, viewer(PLAIN_ADMIN))).toBe(false)
  })
})

describe('the real Security Assistant sidebar group', () => {
  // The REAL NAV_SECTIONS entry, so a config edit (dropping gatePaths, re-adding ungated) fails here.
  const group = NAV_SECTIONS.flatMap((s) => s.entries).find(
    (e): e is NavGroupDef => isGroup(e) && e.label === 'Security Assistant',
  )
  const adminViewer = (a: AdminAccess): NavViewer => ({
    roles: a.roles as NavViewer['roles'], isAdmin: true, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true,
    canView: (k) => canSeeSectionLink(a, k),
  })
  // Non-admins get access = null in the Sidebar, so canView is canSeeSectionLink(null, …) = false.
  const saOnly: NavViewer = { roles: ['sa'], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false }

  it('exists, is section-gated and not ungated (the test is not vacuous)', () => {
    expect(group).toBeDefined()
    expect(group!.ungated).toBeFalsy()
    expect(group!.gatePaths?.length).toBeGreaterThan(0)
  })
  it('an sa + admin with no classification able to view reports-sa still sees it', () => {
    expect(isGroupVisible(group!, adminViewer(SA_ADMIN))).toBe(true)
  })
  it('a plain admin without reports-sa view does not see it, matching the page gate and Cmd-K', () => {
    expect(isGroupVisible(group!, adminViewer(PLAIN_ADMIN))).toBe(false)
    expect(visibleNavLinks(adminViewer(PLAIN_ADMIN)).filter((o) => o.group === 'Security Assistant')).toEqual([])
  })
  it('a plain admin whose classification can view reports-sa sees it', () => {
    const allowed: AdminAccess = { ...PLAIN_ADMIN, restrictions: new Set() }
    expect(isGroupVisible(group!, adminViewer(allowed))).toBe(true)
  })
  it('an sa who is not an admin sees it and its links', () => {
    expect(isGroupVisible(group!, saOnly)).toBe(true)
    expect(visibleNavLinks(saOnly).some((o) => o.group === 'Security Assistant')).toBe(true)
  })
  it('a guard never sees it', () => {
    expect(isGroupVisible(group!, { ...saOnly, roles: ['guard'] })).toBe(false)
  })
})

describe('Cmd-K', () => {
  const saPages = ADMIN_PAGES.filter((p) => p.sectionKey === 'reports-sa')
  const pagesFor = (a: AdminAccess) =>
    pagesForViewer(ADMIN_PAGES, { canView: (k) => canSeeSectionLink(a, k), isSuperAdmin: false, arrivalEnabled: true, guideVisible: true })

  it('there are reports-sa pages to be seen (the test is not vacuous)', () => {
    expect(saPages.length).toBeGreaterThan(0)
  })
  it('sa + admin sees every SA page in the palette; a plain admin without view sees none', () => {
    const hrefs = (a: AdminAccess) => new Set(pagesFor(a).map((p) => p.href))
    for (const p of saPages) {
      expect(hrefs(SA_ADMIN).has(p.href)).toBe(true)
      expect(hrefs(PLAIN_ADMIN).has(p.href)).toBe(false)
    }
  })
  it('a reports-sa JUMP command follows the same rule', () => {
    const cmd = { id: 'x.sa', label: 'Open SA thing', kind: 'jump' as const, href: '/dashboard/reports/securityassistant/critical-incident' }
    expect(filterCommandsByAccess(SA_ADMIN, [cmd]).map((c) => c.id)).toEqual(['x.sa'])
    expect(filterCommandsByAccess(PLAIN_ADMIN, [cmd])).toEqual([])
  })
})
