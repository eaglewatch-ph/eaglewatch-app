// Renders the async Sidebar for different viewers and inspects the element
// tree (server-only helpers like GatedNavItem expanded; client components are
// leaves). The sidebar is data-driven (lib/nav/admin-nav.ts), so these pin the
// RULES the renderer applies to that data: role audiences, section gates,
// super-admin items, the Arrival Sound-Off kill-switch, and Cmd-K parity.
import { describe, it, expect, vi } from 'vitest'
import { isValidElement, Fragment } from 'react'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { ADMIN_PAGES, pagesForNav } from '@/lib/cmdk/pages'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { canOpenSevenDayApprovals } from '@/lib/seven-day/can-open-approvals'
import { NAV_FOOTER, allNavLinks } from '@/lib/nav/admin-nav'
import { isNavLinkActive, isGroupActive } from '@/lib/nav/active'
import { isLinkVisible } from '@/lib/nav/visibility'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const PALETTE_ONLY_HREFS = new Set(allNavLinks().filter((l) => l.paletteOnly).map((l) => l.href))
// Static, not `await import()` after `vi.resetModules()` per test: the cold import of
// Sidebar's graph (~600ms alone) then landed inside the FIRST test's 5s budget and
// timed it out under full-suite load. Imported here it is paid in the file's import
// phase, which has no per-test timeout. Nothing needs a fresh module per test: the
// kill-switch is read per call (lib/deployment-soundoff/enabled.ts), the profile and
// access come from `state` through the mocks below (vi.mock is hoisted above this
// import), and Sidebar keeps no module-level state.
import Sidebar from '../Sidebar'

const state: { profile: any; access: AdminAccess | null; impersonation: { targetName: string } | null } = { profile: null, access: null, impersonation: null }

vi.mock('@/lib/auth', () => ({
  getMyProfile: async () => state.profile,
  activeRoles: (p: { status?: string; roles: string[] } | null) => (p?.status === 'active' ? p.roles : []),
}))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: async () => state.access,
}))

vi.mock('@/lib/impersonation/active', () => ({ getActiveImpersonationCached: async () => state.impersonation }))
// Hoisted so a test can assert the menu is handed THIS action, not just any function.
const m = vi.hoisted(() => ({ stopImpersonation: async () => {} }))
vi.mock('@/app/dashboard/admin/settings/impersonation-actions', () => ({ stopImpersonation: m.stopImpersonation }))

const LEAVES = new Set(['NavItem', 'NavGroup', 'AccountMenu', 'Image', 'ListIcon', 'Link', 'NavGroupMemory', 'FoldAllButton', 'FavouritesBlock'])

function typeName(t: any): string {
  if (typeof t === 'string') return t
  if (t === Fragment) return 'Fragment'
  return t?.displayName || t?.name || t?.render?.displayName || t?.render?.name || 'Anon'
}

function ser(node: any): any {
  if (node === null || node === undefined || node === false || node === true) return []
  if (Array.isArray(node)) return node.flatMap(ser)
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (!isValidElement(node)) return [`<?${typeof node}>`]
  const el = node as any
  const name = typeName(el.type)
  if (el.type === Fragment) return ser(el.props.children)
  // Server-side helper component (e.g. GatedNavItem) — expand it.
  if (typeof el.type === 'function' && !LEAVES.has(name)) return ser(el.type(el.props))
  const props: Record<string, any> = {}
  // Sorted so prop ORDER never matters, only names and values.
  for (const [k, v] of Object.entries(el.props ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (k === 'children') continue
    if (k === 'promise') { props[k] = '<promise>'; continue }
    props[k] = isValidElement(v) || Array.isArray(v) && v.some(isValidElement) ? ser(v) : v
  }
  const children = ser(el.props?.children)
  return [{ t: name, ...(Object.keys(props).length ? { p: props } : {}), ...(children.length ? { c: children } : {}) }]
}


const base = { id: 'u1', full_name: 'Test User', email: 't@example.com', status: 'active', admin_classifications: [] }
function adminAccess(over: Partial<AdminAccess>): AdminAccess {
  return {
    userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
    isActive: true, classifications: [], managerClassifications: [], restrictions: new Set(), ...over,
  }
}
const deny = (cls: string, ...keys: string[]) => new Set(keys.map((k) => `${cls}:${k}:all`))

const SCENARIOS: Record<string, { roles: string[]; access: AdminAccess | null }> = {
  guard: { roles: ['guard'], access: null },
  sa: { roles: ['sa'], access: null },
  supervisor: { roles: ['supervisor'], access: null },
  'guard+supervisor': { roles: ['guard', 'supervisor'], access: null },
  'sa+supervisor': { roles: ['sa', 'supervisor'], access: null },
  'guard+sa': { roles: ['guard', 'sa'], access: null },
  none: { roles: [], access: null },
  discipline_officer: { roles: ['discipline_officer'], access: null },
  superAdmin: { roles: ['admin', 'super_admin'], access: adminAccess({ roles: ['admin', 'super_admin'], isSuperAdmin: true }) },
  plainAdmin: { roles: ['admin'], access: adminAccess({ classifications: ['deployment'] as any }) },
  deptManager: { roles: ['admin', 'department_manager'], access: adminAccess({ roles: ['admin', 'department_manager'], isDepartmentManager: true, classifications: ['deployment'] as any }) },
  restrictedDeployment: {
    roles: ['admin'],
    access: adminAccess({
      classifications: ['deployment'] as any,
      restrictions: deny('deployment', 'human-resources', 'clients', 'discipline', 'manhour', 'reports-admin', 'post-inspections', 'website-leads', 'materials'),
    }),
  },
  restrictedManhourOnly: {
    roles: ['admin'],
    access: adminAccess({
      classifications: ['manhour'] as any,
      restrictions: deny('manhour', 'human-resources', 'clients', 'master-lists', 'deployment', 'discipline', 'materials', 'training', 'reports-sa', 'reports-guard', 'reports-supervisor', 'reports-admin', 'post-inspections', 'website-leads', 'manhour-dmc'),
    }),
  },
  restrictedDisciplineNoManhour: {
    roles: ['admin'],
    access: adminAccess({ classifications: ['discipline'] as any, restrictions: deny('discipline', 'manhour', 'deployment') }),
  },
  // Can view Clients (so the IDOF hub) but neither manhour section.
  restrictedClientsOnly: {
    roles: ['admin'],
    access: adminAccess({
      classifications: ['deployment'] as any,
      restrictions: deny('deployment', 'manhour', 'manhour-dmc', 'deployment', 'human-resources', 'discipline', 'materials', 'reports-admin'),
    }),
  },
  // Reports-admin (Augmentation tab) but no Clients and no manhour section.
  restrictedReportsAdminOnly: {
    roles: ['admin'],
    access: adminAccess({
      classifications: ['deployment'] as any,
      restrictions: deny('deployment', 'clients', 'manhour', 'manhour-dmc', 'deployment', 'human-resources', 'discipline', 'materials'),
    }),
  },
  restrictedEverything: {
    roles: ['admin'],
    access: adminAccess({
      classifications: ['sa'] as any,
      restrictions: deny('sa', 'human-resources', 'clients', 'master-lists', 'website-leads', 'deployment', 'materials', 'discipline', 'manhour-dmc', 'manhour', 'reports-sa', 'reports-guard', 'reports-supervisor', 'reports-admin', 'post-inspections', 'training'),
    }),
  },
}

// Same barred matrix, but the admin also holds the 'sa' role: the reports-sa page gate lets them in
// (passesSectionView), so the Security Assistant group must stay.
SCENARIOS.restrictedEverythingSaRole = {
  roles: ['admin', 'sa'],
  access: adminAccess({ roles: ['admin', 'sa'], classifications: SCENARIOS.restrictedEverything.access!.classifications, restrictions: SCENARIOS.restrictedEverything.access!.restrictions }),
}

type Node = { t: string; p?: Record<string, any>; c?: Node[] } | string

function walk(nodes: Node[], out: Array<Exclude<Node, string>> = []) {
  for (const n of nodes) {
    if (typeof n === 'string') continue
    out.push(n)
    if (n.c) walk(n.c, out)
  }
  return out
}

async function render(name: keyof typeof SCENARIOS, arrival: boolean, impersonation: { targetName: string } | null = null, guide = false) {
  process.env.ARRIVAL_SOUNDOFF_ENABLED = String(arrival)
  process.env.GUARD_GUIDE_ENABLED = String(guide)
  const sc = SCENARIOS[name]
  state.profile = { ...base, roles: sc.roles }
  state.access = sc.access
  state.impersonation = impersonation
  const all = walk(ser(await Sidebar()))
  const items = all.filter((n) => n.t === 'NavItem')
  const groups = all.filter((n) => n.t === 'NavGroup')
  return {
    labels: items.map((n) => n.p!.label as string),
    hrefs: items.map((n) => n.p!.href as string),
    groups: groups.map((n) => n.p!.label as string),
    groupPaths: (label: string) => groups.find((g) => g.p!.label === label)?.p!.paths as string[] | undefined,
    groupExcludePaths: (label: string) => groups.find((g) => g.p!.label === label)?.p!.excludePaths as string[] | undefined,
    groupLabels: (label: string) =>
      walk(groups.find((g) => g.p!.label === label)?.c ?? []).filter((n) => n.t === 'NavItem').map((n) => n.p!.label as string),
    itemProps: (label: string) => items.find((n) => n.p!.label === label)?.p,
    groupProps: (label: string) => groups.find((g) => g.p!.label === label)?.p,
    account: all.find((n) => n.t === 'AccountMenu')?.p,
  }
}

function adminViewer(name: keyof typeof SCENARIOS, arrival: boolean) {
  const sc = SCENARIOS[name]
  return {
    roles: sc.roles as any, isAdmin: true, isSuperAdmin: sc.roles.includes('super_admin'),
    arrivalEnabled: arrival, guideVisible: true, canView: (k: string) => canSeeSectionLink(sc.access, k),
    sevenDayDecider: canOpenSevenDayApprovals(sc.roles, sc.access),
  }
}

describe('Sidebar', () => {
  it('a guard sees the everyone links, the Guard group — nothing admin', async () => {
    const r = await render('guard', true)
    expect(r.groups).toEqual(['Guard'])
    expect(r.labels).toEqual(['Inbox', 'My Training', 'My Documents', 'Home', 'Confirm Arrival', 'Sound-off History', 'Unusual Incident Report', 'SA Manpower'])
  })

  it('a user with no role sees only the everyone links', async () => {
    const r = await render('none', true)
    expect(r.groups).toEqual([])
    expect(r.labels).toEqual(['Inbox', 'My Training', 'My Documents'])
  })

  it('renders the account menu with collapsed roles, and no footer links', async () => {
    const sa = await render('superAdmin', true)
    expect(sa.account).toEqual({ userId: 'u1', name: 'Test User', email: 't@example.com', roles: ['super_admin'], impersonation: null })
    expect(sa.labels).not.toContain('Settings')
    const dm = await render('deptManager', true)
    expect(dm.account!.roles).toEqual(['department_manager'])
    const guard = await render('guard', true)
    expect(guard.account!.roles).toEqual(['guard'])
  })

  it('while impersonating, the account menu gets the target name and the stop action', async () => {
    const r = await render('guard', true, { targetName: 'Juan Cruz' })
    expect(r.account!.impersonation.targetName).toBe('Juan Cruz')
    expect(r.account!.impersonation.stop).toBe(m.stopImpersonation)
  })

  it('field groups follow roles; admins see all three', async () => {
    expect((await render('guard+supervisor', true)).groups).toEqual(['Guard', 'Supervisor'])
    expect((await render('sa', true)).groups).toEqual(['Security Assistant'])
    const admin = await render('plainAdmin', true)
    expect(admin.groups.slice(-3)).toEqual(['Guard', 'Supervisor', 'Security Assistant'])
  })

  it('the Arrival Sound-Off kill-switch removes both arrival links and their group paths', async () => {
    const on = await render('superAdmin', true)
    const off = await render('superAdmin', false)
    expect(on.labels).toEqual(expect.arrayContaining(['Arrival Sound-Off', 'Confirm Arrival']))
    expect(off.labels).not.toContain('Arrival Sound-Off')
    expect(off.labels).not.toContain('Confirm Arrival')
    expect(on.groupPaths('Deployment')).toContain('/dashboard/admin/deployment/arrival-soundoffs')
    expect(off.groupPaths('Deployment')).not.toContain('/dashboard/admin/deployment/arrival-soundoffs')
    expect(off.groupPaths('Guard')).not.toContain('/dashboard/reports/guard/arrival')
  })

  it('Companies hub: Client Groups and Logo Manager are tabs of the one Companies entry, still Cmd-K jumps', async () => {
    const r = await render('superAdmin', true)
    const clients = r.groupLabels('Clients') ?? []
    expect(clients).toContain('Companies')
    for (const l of ['Client Groups', 'Logo Manager']) {
      expect(clients).not.toContain(l)
      expect(r.labels).not.toContain(l)
    }
    expect(r.groupLabels('Management')).not.toContain('Logo Manager')
    expect(r.groupPaths('Management')).not.toContain('/dashboard/admin/clients/companies/logos')
    // Lights on every tab (not on the importer, as before).
    const companies = r.itemProps('Companies')!
    for (const t of [companies.href, '/dashboard/admin/clients/companies/groups', '/dashboard/admin/clients/companies/logos']) expect(isNavLinkActive(t, companies as any)).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/clients/companies/import', companies as any)).toBe(false)
    const palette = new Map(pagesForNav(adminViewer('superAdmin', true)).map((p) => [p.href, p.label]))
    expect(palette.get('/dashboard/admin/clients/companies/groups')).toBe('Client Groups')
    expect(palette.get('/dashboard/admin/clients/companies/logos')).toBe('Logo Manager')
  })

  it('Discipline hub: Overview | Cases are one Discipline entry that lights on both', async () => {
    const r = await render('superAdmin', true)
    const items = r.groupLabels('Discipline')
    expect(items).toContain('Discipline')
    expect(items).not.toContain('Discipline Dashboard')
    expect(items).not.toContain('Discipline Cases')
    const hub = r.itemProps('Discipline')!
    expect(hub.href).toBe('/dashboard/admin/discipline-cases/overview')
    for (const p of ['/dashboard/admin/discipline-cases/overview', '/dashboard/admin/discipline-cases']) expect(isNavLinkActive(p, hub as any)).toBe(true)
    const palette = new Map(pagesForNav(adminViewer('superAdmin', true)).map((p) => [p.href, p.label]))
    expect(palette.get('/dashboard/admin/discipline-cases/overview')).toBe('Discipline Dashboard')
    expect(palette.get('/dashboard/admin/discipline-cases')).toBe('Discipline Cases')
  })

  it('Training hub: Overview and Compliance are one Training entry (Kiosk station stays its own row)', async () => {
    const r = await render('superAdmin', true)
    expect(r.groupLabels('Training')).toEqual(['Training', 'Kiosk station'])
    const hub = r.itemProps('Training')!
    expect(hub.href).toBe('/dashboard/admin/training')
    for (const p of ['/dashboard/admin/training', '/dashboard/admin/training/compliance', '/dashboard/admin/training/refreshers']) expect(isNavLinkActive(p, hub as any)).toBe(true)
    expect(isNavLinkActive('/kiosk', hub as any)).toBe(false)
    const palette = new Map(pagesForNav(adminViewer('superAdmin', true)).map((p) => [p.href, p.label]))
    expect(palette.get('/dashboard/admin/training')).toBe('Training Curricula')
    expect(palette.get('/dashboard/admin/training/compliance')).toBe('Training Compliance')
    // A viewer barred from the training section gets neither the entry nor its Cmd-K jumps.
    expect((await render('restrictedEverything', true)).labels).not.toContain('Training')
    expect(pagesForNav(adminViewer('restrictedEverything', true)).map((p) => p.href)).not.toContain('/dashboard/admin/training/compliance')
  })

  it('Manhour group: Manhour Checks and DMC & DAR are one entry each; Document Archive stays its own row', async () => {
    const r = await render('superAdmin', true)
    const items = r.groupLabels('Manhour')
    expect(items).toEqual(expect.arrayContaining(['DMC & DAR', 'Manhour Checks', 'Document Archive']))
    for (const l of ['DMC', 'DAR', 'Biometrics Audit', 'Manpower Deviation', 'Single-Post Recon']) expect(items).not.toContain(l)
    const checks = r.itemProps('Manhour Checks')!
    expect(checks.href).toBe('/dashboard/admin/manhour/biometrics')
    for (const p of [
      '/dashboard/admin/manhour/biometrics', '/dashboard/admin/manhour/biometrics/b1',
      '/dashboard/admin/manhour/crosscheck-trends', '/dashboard/admin/manhour/manpower-deviation',
      '/dashboard/admin/manhour/single-post-recon', '/dashboard/admin/manhour/single-post-recon/d1',
    ]) expect(isNavLinkActive(p, checks as any), p).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/manhour/archive', checks as any)).toBe(false)
    const dmcDar = r.itemProps('DMC & DAR')!
    expect(dmcDar.href).toBe('/dashboard/admin/manhour/dmc')
    for (const p of ['/dashboard/admin/manhour/dmc', '/dashboard/admin/manhour/dmc/d1/p1', '/dashboard/admin/manhour/dar', '/dashboard/admin/manhour/dar/d1']) expect(isNavLinkActive(p, dmcDar as any), p).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/manhour/archive', dmcDar as any)).toBe(false)
    // Every page that lost its row is still a Cmd-K jump under its old name.
    const palette = new Map(pagesForNav(adminViewer('superAdmin', true)).map((p) => [p.href, p.label]))
    expect(palette.get('/dashboard/admin/manhour/dmc')).toBe('DMC')
    expect(palette.get('/dashboard/admin/manhour/dar')).toBe('DAR')
    expect(palette.get('/dashboard/admin/manhour/biometrics')).toBe('Biometrics Audit')
    expect(palette.get('/dashboard/admin/manhour/manpower-deviation')).toBe('Manpower Deviation')
    expect(palette.get('/dashboard/admin/manhour/single-post-recon')).toBe('Single-Post Recon')
  })

  it('hub entries show when ANY tab is viewable and open the first tab the viewer can use', async () => {
    // manhour-dmc barred, manhour allowed: DMC & DAR survives through DAR and opens it, not the DMC bounce.
    const r = await render('restrictedManhourOnly', true)
    expect(r.groupLabels('Manhour')).toEqual(expect.arrayContaining(['DMC & DAR', 'Manhour Checks']))
    expect(r.itemProps('DMC & DAR')).toMatchObject({ href: '/dashboard/admin/manhour/dmc', target: '/dashboard/admin/manhour/dar' })
    // Everyone who can open the first tab gets no override.
    expect((await render('superAdmin', true)).itemProps('DMC & DAR')!.target).toBeUndefined()
    // IDOF precedent: a Reports-only admin lands on the one hub tab they may open.
    expect((await render('restrictedReportsAdminOnly', true)).itemProps('IDOF Command Center')!.target).toBe('/dashboard/admin/clients/idof/augmentation')
  })

  it('Cmd-K lists DMC only for a viewer who can open it, DAR for anyone with manhour', () => {
    const labels = (name: keyof typeof SCENARIOS) => pagesForNav(adminViewer(name, true)).map((p) => p.label)
    expect(labels('restrictedManhourOnly')).not.toContain('DMC')
    expect(labels('restrictedManhourOnly')).toContain('DAR')
    expect(labels('superAdmin')).toEqual(expect.arrayContaining(['DMC', 'DAR']))
  })

  it("a viewer who can open none of a hub's tabs gets no entry", async () => {
    const r = await render('restrictedEverything', true)
    for (const l of ['Companies', 'Discipline', 'Training', 'Manhour Checks', 'DMC & DAR']) expect(r.labels, l).not.toContain(l)
    // Clients-only: Companies stays, the manhour hubs go.
    const clients = await render('restrictedClientsOnly', true)
    expect(clients.labels).toContain('Companies')
    expect(clients.labels).not.toContain('Manhour Checks')
    expect(clients.labels).not.toContain('DMC & DAR')
    // Discipline-only: the Discipline entry stays, the manhour hubs go.
    const disc = await render('restrictedDisciplineNoManhour', true)
    expect(disc.labels).toContain('Discipline')
    expect(disc.labels).not.toContain('Manhour Checks')
  })

  it('Supervisor group: Portal Guide is a tab of the portal and Accessibility is retired, so only Supervisors Portal remains', async () => {
    const r = await render('supervisor', true)
    expect(r.groupLabels('Supervisor')).toEqual(['Supervisors Portal'])
    expect(r.labels).not.toContain('Accessibility')
    expect(r.labels).not.toContain('Portal Guide')
  })

  it('Trash is super-admin only', async () => {
    expect((await render('superAdmin', true)).labels).toContain('Trash')
    expect((await render('plainAdmin', true)).labels).not.toContain('Trash')
  })

  it('Share Links, CI Email Coverage and Sound-off Duplicates collapse into one Report Tools item', async () => {
    for (const who of ['superAdmin', 'plainAdmin'] as const) {
      const m = (await render(who, true)).groupLabels('Management')
      expect(m).toContain('Report Tools')
      for (const l of ['Share Links', 'CI Email Coverage', 'Sound-off Duplicates']) expect(m).not.toContain(l)
      // SA Payroll Approval deliberately stays its own item (it carries the pending badge).
      expect(m).toContain('SA Payroll Approval')
    }
  })

  it('section restrictions hide whole groups; Management is never section-gated', async () => {
    const r = await render('restrictedDeployment', true)
    // Both Materials rows open pages of the Materials section, so without it the group goes.
    for (const g of ['Clients', 'Human Resources', 'Materials']) expect(r.groups).not.toContain(g)
    // Discipline carries a page gated by another section (Discipline Statistics → deployment), so it shows with exactly the
    // rows this viewer can open (owner 2026-11-11).
    expect(r.groupLabels('Discipline')).toEqual(['Discipline Statistics'])
    // Manhour goes too: its DMC page sits under the manhour layout gate as well as manhour-dmc, so
    // manhour-dmc alone opens nothing (the DMC & DAR entry would only bounce).
    expect(r.groups).not.toContain('Manhour')
    expect(r.labels).not.toContain('DMC & DAR')
    expect(r.groups).toEqual(expect.arrayContaining(['Deployment', 'Management']))
    // …but Management's gated items still honour their own section.
    expect(r.groupLabels('Management')).not.toContain('Post Proposals')
    const none = await render('restrictedEverything', true)
    // Security Assistant is section-gated (reports-sa) like its pages: a plain admin barred from it loses the group…
    expect(none.groups).toEqual(['Management', 'Guard', 'Supervisor'])
    // …while an admin who also holds the sa role keeps it (their reports-sa pages open).
    const saRole = await render('restrictedEverythingSaRole', true)
    expect(saRole.groups).toEqual(['Management', 'Guard', 'Supervisor', 'Security Assistant'])
  })

  // The row would only bounce: every page behind it also asks for view of Clients or Human Resources.
  it('offers Promotion Order only with Materials and one of Clients or Human Resources', async () => {
    const href = '/dashboard/admin/materials/promotion-order'
    const barred = (...keys: string[]) => {
      SCENARIOS.materialsViewer = { roles: ['admin'], access: adminAccess({ classifications: ['deployment'] as any, restrictions: deny('deployment', ...keys) }) }
      return render('materialsViewer', true)
    }
    const neither = await barred('clients', 'human-resources')
    expect(neither.groupLabels('Materials')).toEqual(['Duty Detail Order'])
    expect(pagesForNav(adminViewer('materialsViewer', true)).map((p) => p.href)).not.toContain(href)
    for (const one of ['clients', 'human-resources']) {
      expect((await barred(one)).groupLabels('Materials')).toEqual(['Duty Detail Order', 'Promotion Order'])
    }
  })

  it('IDOF hub: one Manhour entry (owner 2026-09-28) — Augmentation / Post Proposals are hub tabs, not sidebar links', async () => {
    const r = await render('superAdmin', true)
    expect(r.groupLabels('Manhour')).toContain('IDOF Command Center')
    for (const l of ['IDOF Command Center', 'Augmentation', 'Post Proposals']) expect(r.groupLabels('Management')).not.toContain(l)
    expect(r.labels).not.toContain('Augmentation')
    expect(r.labels).not.toContain('Post Proposals')
    const idof = r.itemProps('IDOF Command Center')
    expect(idof?.href).toBe('/dashboard/admin/clients/idof')
    // Lights on EVERY hub tab now (all of them live under Manhour).
    expect(idof?.exactMatch).toBeUndefined()
    expect(idof?.badgeSource).toBe('pendingIdofHub')
    expect(r.groupPaths('Manhour')).toContain('/dashboard/admin/clients/idof')
    // Waiting on Accounting is a hub tab (its own pill on the tab strip), not a sidebar row; it stays a Cmd-K jump.
    expect(r.labels).not.toContain('Waiting on Accounting')
    const waitingLink = allNavLinks().find((l) => l.href === '/dashboard/admin/clients/idof/waiting-on-accounting')
    expect(waitingLink).toMatchObject({ paletteOnly: true, gated: true })
    expect(waitingLink?.palette && waitingLink.palette.keywords).toEqual(['idof', 'accounting', 'history log'])
    expect(ADMIN_PAGES.some((p) => p.href === '/dashboard/admin/clients/idof/waiting-on-accounting')).toBe(true)
    expect(r.groupPaths('Management')?.some((p) => p.startsWith('/dashboard/admin/clients/idof'))).toBe(false)
  })

  it('an admin who can view Clients but no manhour section still gets Manhour, holding only IDOF', async () => {
    const r = await render('restrictedClientsOnly', true)
    expect(r.groupLabels('Manhour')).toEqual(['IDOF Command Center'])
  })

  it('a Reports-only admin (Augmentation tab, no Clients) still gets the IDOF entry point', async () => {
    const r = await render('restrictedReportsAdminOnly', true)
    expect(r.groupLabels('Manhour')).toEqual(['IDOF Command Center'])
  })

  it('no hub tab viewable (no Clients, no Reports-admin) → no IDOF entry', async () => {
    const r = await render('restrictedDeployment', true)
    expect(r.labels).not.toContain('IDOF Command Center')
    expect(r.labels).not.toContain('Waiting on Accounting')
  })

  it('Discipline is gated on the discipline section alone, not on its Biometrics quick-link', async () => {
    const noManhour = await render('restrictedDisciplineNoManhour', true)
    expect(noManhour.groupLabels('Discipline')).toEqual(['Discipline', 'AWOL 90-Day List'])
    const manhourOnly = await render('restrictedManhourOnly', true)
    expect(manhourOnly.groups).not.toContain('Discipline')
    expect(manhourOnly.groups).toContain('Manhour')
  })

  // Owner 2026-10-08: on a phone the links under Security Assistant (the last
  // group) couldn't be reached — scrolling snapped back. `h-screen` is 100vh,
  // which mobile browsers size as if their toolbar were hidden, so the bottom
  // of the list sat behind the toolbar.
  it('fits the visible phone screen: dynamic height, contained scroll, home-indicator clearance', async () => {
    const all = walk(ser(await (render('superAdmin', true), Sidebar())))
    const aside = all.find((n) => n.t === 'aside')!.p!.className as string
    const nav = all.find((n) => n.t === 'nav')!.p!.className as string
    expect(aside.split(' ')).toContain('h-dvh')
    expect(aside).not.toMatch(/\bh-screen\b/)
    expect(nav.split(' ')).toEqual(expect.arrayContaining(['overflow-y-auto', 'overscroll-contain']))
    expect(nav).toContain('env(safe-area-inset-bottom)')
  })

  it('no longer mounts NavGroupMemory (the dashboard layout does, inside the keyed CmdKProvider)', async () => {
    const tree = walk(ser(await (render('superAdmin', true), Sidebar())))
    expect(tree.find((n) => n.t === 'NavGroupMemory')).toBeUndefined()
  })

  it('palette-only links never render in the sidebar', async () => {
    const r = await render('superAdmin', true)
    for (const l of ['Out Guards', 'Audit Log', 'Cron Health', 'Allowance Review', 'Post Inspections — Guide', 'Augmentation', 'Post Proposals', 'Waiting on Accounting']) expect(r.labels).not.toContain(l)
  })

  it('UIR is not a Management sidebar item but stays a Cmd-K jump', async () => {
    const r = await render('superAdmin', true)
    expect(r.groupLabels('Management')).not.toContain('UIR')
    expect(r.groupPaths('Management')?.some((p) => p.includes('/securityassistant/uir'))).toBe(false)
    expect(ADMIN_PAGES.some((p) => p.href === '/dashboard/reports/securityassistant/uir/approved')).toBe(true)
  })

  it('every link a super admin sees is a Cmd-K page', async () => {
    const r = await render('superAdmin', true)
    // Blindness floor, not an exact count: rows folded into tabs (IDOF hub,
    // Biometrics Audit | Trends, Report Tools, the admin hubs) move to paletteOnly and lower it on purpose.
    // 64 -> 63 when Settings left the sidebar footer for the account menu; lowered again when
    // Companies, Discipline, Training, Manhour Checks and DMC & DAR each folded their pages into tabs.
    expect(r.hrefs.length).toBeGreaterThanOrEqual(51)
    const palette = new Set(ADMIN_PAGES.map((p) => p.href))
    expect(r.hrefs.filter((h) => !palette.has(h))).toEqual([])
  })
})

describe('Cmd-K parity — non-admin', () => {
  const viewers = ['guard', 'sa', 'supervisor', 'guard+supervisor', 'discipline_officer', 'none'] as const
  for (const name of viewers) {
    for (const arrival of [true, false]) {
      it(`${name} (arrival ${arrival}): palette hrefs == sidebar hrefs + Settings (+ palette-only jumps)`, async () => {
        const r = await render(name, arrival)
        const pages = pagesForNav({
          roles: SCENARIOS[name].roles as any, isAdmin: false, isSuperAdmin: false,
          arrivalEnabled: arrival, guideVisible: false, canView: () => false,
        })
        // Dedupe sidebar hrefs (a link shown twice is one page). No non-admin-visible
        // link carries palette: false today (grep of lib/nav/admin-nav.ts: the only one is
        // the gated Biometrics Audit quick-link, which a non-admin cannot see), so nothing
        // is subtracted from expected; if one ever appears this test reds and must subtract it.
        // paletteOnly links are Cmd-K jumps by design (never rendered in the sidebar), so
        // they are set aside here and pinned per viewer in the test below.
        const expected = [...new Set(r.hrefs)].concat(NAV_FOOTER.map((l) => l.href))
        const sidebarBacked = pages.map((p) => p.href).filter((h) => !PALETTE_ONLY_HREFS.has(h))
        expect(sidebarBacked.sort()).toEqual(expected.sort())
      })
    }
  }
  it('palette-only jumps per viewer: only an SA gets the three inspection lists; supervisors get the Portal Guide', () => {
    const jumps = (name: (typeof viewers)[number]) =>
      pagesForNav({
        roles: SCENARIOS[name].roles as any, isAdmin: false, isSuperAdmin: false,
        arrivalEnabled: true, guideVisible: false, canView: () => false,
      }).map((p) => p.href).filter((h) => PALETTE_ONLY_HREFS.has(h)).sort()
    expect(jumps('sa')).toEqual([INSPECTION_LIST_PATH.mcdo, INSPECTION_LIST_PATH.planet_sports, INSPECTION_LIST_PATH.other_det].sort())
    const GUIDE = '/dashboard/supervisors-portal/guide'
    for (const name of viewers) {
      if (name === 'sa') continue
      expect(jumps(name)).toEqual(name === 'supervisor' || name === 'guard+supervisor' ? [GUIDE] : [])
    }
  })
  describe('Guard Guide switch', () => {
    const GUIDE = '/dashboard/reports/guard/guide'
    const guardViewer = (guideVisible: boolean) => ({
      roles: ['guard'] as any, isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible, canView: () => false,
    })
    it('a guard does not see Guard Guide in the sidebar, its group paths or Cmd-K while the switch is off', async () => {
      const r = await render('guard', true)
      expect(r.hrefs).not.toContain(GUIDE)
      expect(r.groupPaths('Guard')).not.toContain(GUIDE)
      expect(pagesForNav(guardViewer(false)).map((p) => p.href)).not.toContain(GUIDE)
    })
    it('a guard sees it in all three once the switch is on, and the palette matches the sidebar', async () => {
      const r = await render('guard', true, null, true)
      expect(r.hrefs).toContain(GUIDE)
      expect(r.labels).toContain('Guard Guide')
      expect(r.groupPaths('Guard')).toContain(GUIDE)
      const pages = pagesForNav(guardViewer(true)).map((p) => p.href)
      expect(pages).toContain(GUIDE)
      expect(pages.filter((h) => !PALETTE_ONLY_HREFS.has(h)).sort()).toEqual(
        [...new Set(r.hrefs)].concat(NAV_FOOTER.map((l) => l.href)).sort(),
      )
    })
    it('an admin sees it whether the switch is on or off', async () => {
      expect((await render('plainAdmin', true, null, false)).hrefs).toContain(GUIDE)
      expect((await render('plainAdmin', true, null, true)).hrefs).toContain(GUIDE)
    })
    it('an admin restricted from reports-guard does not see it', async () => {
      expect((await render('restrictedEverything', true, null, true)).hrefs).not.toContain(GUIDE)
    })

    // The Guard group holds Guard Guide for guards and admins; supervisors and SAs get their own group's
    // entry (Supervisor Guide / SA Guide), both opening the guide at the supervisors anchor. No top-level row.
    describe('entries for supervisors and SAs', () => {
      const SUP = `${GUIDE}#for-supervisors`
      const guideRows = (r: Awaited<ReturnType<typeof render>>) => r.hrefs.filter((h) => h.split('#')[0] === GUIDE)
      const paletteRows = (name: keyof typeof SCENARIOS, guideVisible: boolean) =>
        pagesForNav({
          roles: SCENARIOS[name].roles as any, isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible, canView: () => false,
        }).filter((p) => p.href.split('#')[0] === GUIDE)

      it('sa-only: SA Guide in the Security Assistant group, linking to the anchor; no Guard group, no Guard Guide', async () => {
        const r = await render('sa', true, null, true)
        expect(guideRows(r)).toEqual([SUP])
        expect(r.groupLabels('Security Assistant')).toContain('SA Guide')
        expect(r.groupLabels('Security Assistant').at(-1)).toBe('SA Guide')
        expect(r.labels).not.toContain('Guard Guide')
        expect(r.groups).not.toContain('Guard')
        expect(r.itemProps('SA Guide')).toMatchObject({ href: SUP })
        expect(paletteRows('sa', true).map((p) => p.label)).toEqual(['SA Guide'])
      })
      it('supervisor-only: Supervisor Guide in the Supervisor group, after Supervisors Portal', async () => {
        const r = await render('supervisor', true, null, true)
        expect(guideRows(r)).toEqual([SUP])
        expect(r.groupLabels('Supervisor')).toEqual(['Supervisors Portal', 'Supervisor Guide'])
        expect(r.labels).not.toContain('Guard Guide')
        expect(paletteRows('supervisor', true).map((p) => p.label)).toEqual(['Supervisor Guide'])
      })
      it('sa+supervisor: both sidebar rows, ONE Cmd-K row (Supervisor Guide)', async () => {
        const r = await render('sa+supervisor', true, null, true)
        expect(r.groupLabels('Supervisor')).toContain('Supervisor Guide')
        expect(r.groupLabels('Security Assistant')).toContain('SA Guide')
        expect(paletteRows('sa+supervisor', true).map((p) => p.label)).toEqual(['Supervisor Guide'])
      })
      it.each(['guard', 'guard+supervisor', 'guard+sa'] as const)('%s: keeps the Guard group item', async (name) => {
        const r = await render(name, true, null, true)
        expect(r.groupLabels('Guard')).toContain('Guard Guide')
        expect(paletteRows(name, true).map((p) => p.label)).toContain('Guard Guide')
      })
      it('guard-only: no Supervisor Guide or SA Guide anywhere', async () => {
        const r = await render('guard', true, null, true)
        expect(r.labels).not.toContain('Supervisor Guide')
        expect(r.labels).not.toContain('SA Guide')
        expect(guideRows(r)).toEqual([GUIDE])
      })
      it.each(['plainAdmin', 'superAdmin'] as const)('%s: Guard Guide, Supervisor Guide and SA Guide in their own groups, switch on or off', async (name) => {
        for (const sw of [true, false]) {
          const r = await render(name, true, null, sw)
          expect(r.groupLabels('Guard')).toContain('Guard Guide')
          expect(r.groupLabels('Supervisor')).toContain('Supervisor Guide')
          expect(r.groupLabels('Security Assistant')).toContain('SA Guide')
        }
      })
      it.each(['sa', 'supervisor', 'sa+supervisor', 'guard'] as const)('%s: none while the switch is off (sidebar and Cmd-K)', async (name) => {
        expect(guideRows(await render(name, true, null, false))).toHaveLength(0)
        expect(paletteRows(name, false)).toHaveLength(0)
      })
      it.each(['none', 'discipline_officer'] as const)('%s: never gets an entry', async (name) => {
        expect(guideRows(await render(name, true, null, true))).toHaveLength(0)
        expect(paletteRows(name, true)).toHaveLength(0)
      })
      // The header highlight comes from the paths/excludePaths Sidebar hands NavGroup (NavGroup runs
      // isGroupActive on them): Guard's prefix still covers the guide page, so only excludePaths keeps
      // the Guard header dark when the Supervisor group owns the guide.
      it.each(['guard+supervisor', 'plainAdmin'] as const)('%s: on the guide and its topic pages only the Supervisor header lights, not Guard', async (name) => {
        const r = await render(name, true, null, true)
        const props = (label: string) => ({ paths: r.groupPaths(label)!, excludePaths: r.groupExcludePaths(label) })
        for (const page of [GUIDE, GUIDE + '/awol']) {
          expect(isGroupActive(page, props('Guard'))).toBe(false)
          expect(isGroupActive(page, props('Supervisor'))).toBe(true)
        }
        expect(isGroupActive('/dashboard/reports/guard', props('Guard'))).toBe(true)
      })
      it('the supervisor and SA entries light on the guide and its topic pages, and not elsewhere', () => {
        for (const label of ['Supervisor Guide', 'SA Guide']) {
          const link = allNavLinks().find((l) => l.label === label)!
          expect(isNavLinkActive(GUIDE, link)).toBe(true)
          expect(isNavLinkActive(GUIDE + '/awol', link)).toBe(true)
          expect(isNavLinkActive('/dashboard/reports/guard', link)).toBe(false)
          expect(isNavLinkActive('/dashboard/reports/securityassistant', link)).toBe(false)
        }
      })
    })
  })

  it('guard with the kill-switch off: no Confirm Arrival in either', async () => {
    const r = await render('guard', false)
    const pages = pagesForNav({ roles: ['guard'], isAdmin: false, isSuperAdmin: false, arrivalEnabled: false, guideVisible: false, canView: () => false })
    expect(r.hrefs).not.toContain('/dashboard/reports/guard/arrival')
    expect(pages.map((p) => p.href)).not.toContain('/dashboard/reports/guard/arrival')
  })
})

describe('Cmd-K parity — admin', () => {
  const admins = [
    'superAdmin', 'plainAdmin', 'deptManager', 'restrictedDeployment', 'restrictedManhourOnly',
    'restrictedDisciplineNoManhour', 'restrictedClientsOnly', 'restrictedReportsAdminOnly',
    'restrictedEverything', 'restrictedEverythingSaRole',
  ] as const
  const SA_PAYROLL_APPROVAL = '/dashboard/reports/admin/sa-payroll'
  for (const name of admins) {
    for (const arrival of [true, false]) {
      it(`${name} (arrival ${arrival}): palette hrefs == sidebar hrefs + footer (+ palette-only jumps)`, async () => {
        const r = await render(name, arrival)
        const pages = pagesForNav(adminViewer(name, arrival))
        // A hub row shows in the sidebar through any openable tab, but the palette lists it under its own
        // href, so it is absent there when that tab is not openable (DMC for a viewer barred from manhour-dmc).
        const v = adminViewer(name, arrival)
        const paletteGone = new Set(
          allNavLinks().filter((l) => l.hub && !l.paletteOnly && !isLinkVisible(l, v, { palette: true })).map((l) => l.href),
        )
        // A `hiddenWhenViewable` row (HR Old Scans for a viewer who also sees Deployment) is the reverse: palette only, no sidebar row.
        const sidebarGone = allNavLinks().filter((l) => l.hiddenWhenViewable && !l.paletteOnly && isLinkVisible(l, v, { palette: true }) && !isLinkVisible(l, v)).map((l) => l.href)
        const expected = [...new Set(r.hrefs)].filter((h) => !paletteGone.has(h)).concat(NAV_FOOTER.map((l) => l.href), sidebarGone)
        const sidebarBacked = pages.map((p) => p.href).filter((h) => !PALETTE_ONLY_HREFS.has(h))
        expect(sidebarBacked.sort()).toEqual(expected.sort())
      })
      it(`${name} (arrival ${arrival}): every palette-only jump passes its own section check`, () => {
        const v = adminViewer(name, arrival)
        const jumps = pagesForNav(v).filter((p) => PALETTE_ONLY_HREFS.has(p.href))
        for (const p of jumps) if (p.sectionKey) expect(canSeeSectionLink(SCENARIOS[name].access, p.sectionKey)).toBe(true)
      })
    }
  }
  it('SA Payroll Approval is in neither the sidebar nor the palette for an admin barred from reports-admin', async () => {
    const r = await render('restrictedEverything', true)
    expect(r.hrefs).not.toContain(SA_PAYROLL_APPROVAL)
    expect(pagesForNav(adminViewer('restrictedEverything', true)).map((p) => p.href)).not.toContain(SA_PAYROLL_APPROVAL)
  })
  it('SA Payroll Approval stays in both for a super admin', async () => {
    const r = await render('superAdmin', true)
    expect(r.hrefs).toContain(SA_PAYROLL_APPROVAL)
    expect(pagesForNav(adminViewer('superAdmin', true)).map((p) => p.href)).toContain(SA_PAYROLL_APPROVAL)
  })
})
