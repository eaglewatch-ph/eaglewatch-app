import type { ReactElement } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Owner decision 2026-10-06 (E2), read-scope half: a viewer in the admin tier
// (super_admin, department_manager) must get the same wide READ scope as the
// literal 'admin' role — decided by isAdminRole, not by the 'admin' role that
// is injected at write time. Each viewer below carries NO 'admin' role.
// Write affordances (delete / edit / acknowledge / approve / encode) mirror server
// actions that check the same admin tier (isAdminRole), so a super_admin-only and a
// department_manager-only viewer get them too — the code must not depend on the
// injected 'admin' bit. Beyond 12 Hours: the report is filed by supervisors and the admin tier (guards no longer file it), and only a
// department holder (Post Deployment / Manhour, their manager, a Super Admin or Department Manager) may acknowledge a Final report.
//
// The real pages run; only the data layer is faked. The fake records every
// query, so "elevated scope" is observable as the ABSENCE of the
// `.eq('submitted_by', <viewer>)` narrowing on the page's main table.

let viewerRoles: string[] = []
let tableData: Record<string, unknown> = {}
let sectionEditable = true
let adminClassifications: string[] = ['operations']
const calls: { table: string; method: string; args: unknown[] }[] = []

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
  // The pages read ACTIVE roles through getMyActiveRoles (#2093); the viewer in these tests is an active account.
  getMyActiveRoles: vi.fn(async () => viewerRoles),
  getMyEmployeeId: vi.fn(async () => null),
  findEmployeeIdForUser: vi.fn(async () => null),
  requireSupervisorOrAdmin: vi.fn(async () => { throw new Error('Forbidden') }),
}))
vi.mock('@/lib/settings/get-display-prefs', () => ({
  getCurrentUserRoles: vi.fn(async () => viewerRoles),
}))
// The section-view gate (PR C) has its own tests (sa-pages-section-gate + require); here only the page's own logic is under test.
vi.mock('@/lib/admin-rbac/require', async (orig) => ({
  ...(await orig<object>()),
  requireSectionViewPage: vi.fn(async () => ({})),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-06T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-06',
}))

function client() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u-viewer' } } }) },
    rpc: async () => ({ data: [], error: null }),
    from: (table: string) => {
      const data = table === 'profiles' ? { status: 'active', roles: viewerRoles } : (tableData[table] ?? [])
      const result = { data, error: null, count: Array.isArray(data) ? data.length : 1 }
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res(result)
          return (...args: unknown[]) => { calls.push({ table, method: String(prop), args }); return chain }
        },
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()), hasAdminClient: () => false }))
// The own-employee lookup (the viewer's own DTR cells) is irrelevant here and would read through the mocked service-role client.
vi.mock('@/lib/dtr/own-record', () => ({ viewerOwnEmployeeIds: async () => [] }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/soundoff-board-extras', () => ({
  loadBoardExtras: async () => ({ uirMarks: {}, otherReports: {}, streaks: {}, callGuards: {} }),
}))
vi.mock('@/lib/ui/request-layout', () => ({ getRequestLayout: async () => 'laptop' }))

// Everything past the scope decision is irrelevant here — keep the imports cheap.
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspectionsDet: vi.fn() }))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({
  SetBreadcrumbs: () => null,
  BreadcrumbName: () => null,
}))

// Client pages (McDonald's / Planet Sports): the heavy loaders are faked; the pages run for real.
const examArgs: { current: Record<string, unknown> | null } = { current: null }
const scopeArgs: { isAdmin: boolean | null } = { isAdmin: null }
vi.mock('@/lib/dtr-scope', async (orig) => ({
  ...(await orig<object>()),
  getAccessibleDetachmentIds: vi.fn(async (_s: unknown, _u: string, isAdmin: boolean) => { scopeArgs.isAdmin = isAdmin; return isAdmin ? null : [] }),
  // the exam-summary page + export now ask for the SA-ACTIONABLE set (head SAs act on a whole client)
  getManpowerEditableDetachmentIds: vi.fn(async () => []),
  getSaActionableDetachmentIds: vi.fn(async (_s: unknown, _u: string, isAdmin: boolean) => { scopeArgs.isAdmin = isAdmin; return isAdmin ? null : [] }),
}))
// A realistic snapshot, read by the REAL canEditSection: super_admin / department_manager bypass
// classification; a literal admin carries a classification that is read-only on reports-sa when
// `sectionEditable` is false.
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<object>()),
  getAdminAccess: vi.fn(async () => ({
    isActive: true,
    userId: 'u-viewer',
    roles: viewerRoles,
    isSuperAdmin: viewerRoles.includes('super_admin'),
    isDepartmentManager: viewerRoles.includes('department_manager'),
    isAdmin: viewerRoles.some((r) => ['admin', 'super_admin', 'department_manager'].includes(r)),
    classifications: adminClassifications,
    managerClassifications: [],
    restrictions: new Set(sectionEditable ? [] : ['operations:reports-sa:write']),
  })),
}))
vi.mock('@/lib/store-groups/server', () => ({ resolveCanEditGroups: vi.fn(async () => false) }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/soundoff-page-data', () => ({
  buildSoundoffPageData: vi.fn(async () => ({ groupsUnavailable: true })),
}))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader', () => ({
  loadManhourDeviationData: vi.fn(async () => ({ blocks: [], periods: [], periodStart: '2026-10-01', periodEnd: '2026-10-31', allDetachments: [] })),
}))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/noncompliance-loader', () => ({
  defaultPeriod: () => ({ start: '2026-10-01', end: '2026-10-31' }),
  // canFilterBySa mirrors the real loader for these viewers: the admin tier (isAdmin) may filter by SA, anyone else here may not.
  loadNonComplianceData: vi.fn(async (a: { isAdmin: boolean }) => ({
    attendance: [], uir: [], inspection: [], saOptions: [], detachments: [],
    canFilterBySa: a.isAdmin, currentSaFilter: null, periodStart: '2026-10-01', periodEnd: '2026-10-31', loadError: null,
  })),
}))
vi.mock('@/lib/client-exams/loader', () => ({
  loadClientExamSummary: vi.fn(async (args: Record<string, unknown>) => { examArgs.current = args; return {} }),
}))
vi.mock('@/components/reports/dmc/DtrPivotTable', () => ({ default: function DtrPivotTable() { return null } }))
// Guard home (?as= picker): only the page's own gate is under test.
vi.mock('@/lib/dashboard/role-home/fetchers/guard/soundoff-state', () => ({ getGuardTodaySoundoffState: vi.fn(async () => ({ state: 'off_duty' })) }))
vi.mock('@/components/dashboard/role-home/RoleHomeHeader', () => ({ RoleHomeHeader: () => null }))
vi.mock('@/components/dashboard/role-home/RoleHomeGrid', () => ({ RoleHomeGrid: () => null }))
vi.mock('@/components/dashboard/role-home/SubjectHomePicker', () => ({ SubjectHomePicker: function SubjectHomePicker() { return null } }))
vi.mock('@/components/guard-home/SoundoffHero', () => ({ default: () => null }))
vi.mock('@/components/guard-home/GuardHomeBottomBar', () => ({ default: () => null }))
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/PlanetSportsTabBar', () => ({ default: () => null }))
vi.mock('@/components/store-groups/GroupsStrip', () => ({ GroupsUnavailableNotice: () => null }))

import DetList from '../securityassistant/inspection/det/page'
import OtherList from '../securityassistant/inspection/other/page'
import OtherDetail from '../securityassistant/inspection/other/[id]/page'
import Beyond12List from '../beyond-12-hours/page'
import Beyond12Detail from '../beyond-12-hours/[id]/page'
import GuardUirDetail from '../guard/uir/[id]/page'
import OtherActivitiesDashboard from '../securityassistant/inspection/other/OtherActivitiesDashboard'
import McdoSoundoff from '../securityassistant/mcdonalds/soundoff/page'
import PsSoundoff from '../securityassistant/planet-sports/soundoff/page'
import McdoManhour from '../securityassistant/mcdonalds/manhour-deviation/page'
import PsManhour from '../securityassistant/planet-sports/manhour-deviation/page'
import McdoNoncompliance from '../securityassistant/mcdonalds/noncompliance/page'
import PsNoncompliance from '../securityassistant/planet-sports/noncompliance/page'
import McdoExamSummary from '../securityassistant/mcdonalds/exam-summary/page'
import { GET as examSummaryExport } from '../securityassistant/mcdonalds/exam-summary/export/route'
import McdoDtr from '../securityassistant/mcdonalds/dtr/page'
import PsDtr from '../securityassistant/planet-sports/dtr/page'
import GuardHome from '../guard/page'
import { SubjectHomePicker } from '@/components/dashboard/role-home/SubjectHomePicker'
import CriticalIncidentList from '../securityassistant/critical-incident/page'
import CriticalIncidentDetail from '../securityassistant/critical-incident/[id]/page'

const sp = { searchParams: Promise.resolve({}) }
const idParams = { params: Promise.resolve({ id: 'x-1' }) }

function walk(node: unknown, visit: (el: ReactElement<any>) => boolean): ReactElement<any> | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const hit = walk(n, visit); if (hit) return hit }
    return null
  }
  const el = node as ReactElement<any>
  if (visit(el)) return el
  return walk(el.props?.children, visit)
}

// The det list defers its query to an inner async component: run it so the
// real query is recorded too.
async function runDet() {
  const tree = await DetList()
  const section = walk(tree, (el) => typeof el.type === 'function' && el.props?.isElevated !== undefined && el.props?.userId !== undefined)
  expect(section).not.toBeNull()
  await (section!.type as (p: unknown) => Promise<unknown>)(section!.props)
}

const NARROWED = (table: string) =>
  calls.some((c) => c.table === table && c.method === 'eq' && c.args[0] === 'submitted_by' && c.args[1] === 'u-viewer')

// [label, main table, run the page, a non-elevated role that must stay narrowed, table data]
const SCOPE_CASES: [string, string, () => unknown, string, Record<string, unknown>][] = [
  ['SA inspection (Other Detachments) list', 'sa_inspections_det', runDet, 'sa', {}],
  ['Other Activities list', 'sa_other_activities_with_prev', () => OtherList(sp), 'sa', {}],
  ['Other Activities detail', 'sa_other_activities', () => OtherDetail(idParams), 'sa', { sa_other_activities: { id: 'x-1', category: 'x' } }],
  ['Beyond 12 hours list', 'beyond_12_hours', () => Beyond12List(sp), 'guard', {}],
  ['Guard UIR detail', 'guard_uirs', () => GuardUirDetail(idParams), 'guard', { guard_uirs: { id: 'x-1', review_status: 'pending' } }],
]

beforeEach(() => { viewerRoles = []; tableData = {}; calls.length = 0; sectionEditable = true; adminClassifications = ['operations'] })

describe.each(SCOPE_CASES)('%s read scope', (_name, table, run, scopedRole, data) => {
  it.each([['super_admin'], ['department_manager']])(
    'shows a %s that carries no admin role every submitter, not only their own',
    async (role) => {
      viewerRoles = [role]; tableData = data
      await run()
      expect(calls.some((c) => c.table === table)).toBe(true)
      expect(NARROWED(table)).toBe(false)
    },
  )

  it('still shows the literal admin role every submitter', async () => {
    viewerRoles = ['admin']; tableData = data
    await run()
    expect(NARROWED(table)).toBe(false)
  })

  it(`still narrows a plain ${scopedRole} to their own submissions`, async () => {
    viewerRoles = [scopedRole]; tableData = data
    await run()
    expect(NARROWED(table)).toBe(true)
  })
})

describe('write affordances follow the admin tier for a viewer without the admin role', () => {
  async function otherListProps(roles: string[]) {
    viewerRoles = roles
    const tree = await OtherList(sp)
    const dash = walk(tree, (el) => el.type === OtherActivitiesDashboard)
    expect(dash).not.toBeNull()
    return dash!.props as { isElevated: boolean; isAdmin: boolean }
  }

  it.each([['super_admin'], ['department_manager']])(
    'Other Activities list: a %s-only viewer gets the SA column AND the edit/delete row actions',
    async (role) => {
      expect(await otherListProps([role])).toMatchObject({ isElevated: true, isAdmin: true })
    },
  )

  it('Other Activities list: the literal admin role still gets the row actions', async () => {
    expect(await otherListProps(['admin'])).toMatchObject({ isElevated: true, isAdmin: true })
  })

  const NEW_HREF = '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new'

  it.each([['super_admin'], ['department_manager'], ['admin'], ['supervisor']])('Beyond 12 hours list: a %s viewer gets "+ New Report" (the supervisor portal form)', async (role) => {
    viewerRoles = [role]
    expect(walk(await Beyond12List(sp), (el) => el.props?.href === NEW_HREF)).not.toBeNull()
  })

  it('Beyond 12 hours list: a guard gets no "+ New Report"', async () => {
    viewerRoles = ['guard']
    expect(walk(await Beyond12List(sp), (el) => el.props?.href === NEW_HREF)).toBeNull()
  })

  // The Acknowledge button belongs to a department holder only, and only on a Final report: a plain admin without the department
  // (and a viewer in no admin tier) gets none.
  it('Beyond 12 hours detail: the Acknowledge button follows the department, not the admin tier alone', async () => {
    const finalRow = { id: 'x-1', review_status: 'pending', report_type: 'beyond_12_hours', stage: 'final', filed_via: 'supervisor', created_at: '2026-10-05T00:00:00Z',
      incident_date: '2026-10-05', detachment_id: 'd-1', deployment_ack_at: null, manhour_ack_at: null, updated_at: '2026-10-05T00:00:00.5+00:00' }
    const ackFor = async (roles: string[], classifications: string[], row: Record<string, unknown> = finalRow) => {
      viewerRoles = roles; adminClassifications = classifications
      tableData = { beyond_12_hours: row }
      const chips = walk(await Beyond12Detail({ params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }), searchParams: Promise.resolve({}) }), (el) => el.props && 'canAck' in el.props)
      return chips!.props.canAck as string[]
    }
    expect(await ackFor(['admin'], ['deployment'])).toEqual(['deployment'])
    expect(await ackFor(['admin'], ['manhour'])).toEqual(['manhour'])
    expect(await ackFor(['super_admin'], [])).toEqual(['deployment', 'manhour'])
    expect(await ackFor(['department_manager'], [])).toEqual(['deployment', 'manhour'])
    expect(await ackFor(['admin'], ['operations'])).toEqual([]) // a plain admin without the department
    expect(await ackFor(['guard'], [])).toEqual([])
    expect(await ackFor(['super_admin'], [], { ...finalRow, stage: 'initial' })).toEqual([]) // not Final yet
  })
})

// ---------------------------------------------------------------------------
// McDonald's / Planet Sports pages. READ scope (`isAdmin`, the SA filter, every
// store) follows the admin tier, and so do the WRITE affordances (`userIsAdminTier`,
// `viewerIsAdmin`, `canApprove`, DTR `isAdmin`, exam `canEdit` /
// `canManagePeriods`): the actions they mirror check the same tier.

const propsOf = (tree: unknown, key: string) => walk(tree, (el) => el.props && key in el.props)?.props as Record<string, any> | undefined

const CLIENT_PAGES: [string, (r: string[]) => Promise<unknown>, string, string][] = [
  ["McDonald's sound-off", async () => McdoSoundoff(sp), 'userIsAdminTier', 'isAdmin'],
  ['Planet Sports sound-off', async () => PsSoundoff(sp), 'userIsAdminTier', 'isAdmin'],
  ["McDonald's manhour deviation", async () => McdoManhour(sp), 'viewerIsAdmin', 'isAdmin'],
  ['Planet Sports manhour deviation', async () => PsManhour(sp), 'viewerIsAdmin', 'isAdmin'],
  ["McDonald's non-compliance", async () => McdoNoncompliance(sp), 'canApprove', 'isAdmin'],
  ['Planet Sports non-compliance', async () => PsNoncompliance(sp), 'canApprove', 'isAdmin'],
  ["McDonald's DTR", async () => McdoDtr(sp), 'isAdmin', 'showSaFilter'],
  ['Planet Sports DTR', async () => PsDtr(sp), 'isAdmin', 'showSaFilter'],
]

describe.each(CLIENT_PAGES)('%s: read scope wide, write flag follows the admin tier', (_n, run, writeKey, readKey) => {
  const flags = async (roles: string[]) => {
    viewerRoles = roles
    const tree = await run(roles)
    const p = propsOf(tree, writeKey)
    expect(p).toBeDefined()
    return { write: p![writeKey], read: p![readKey] }
  }

  it.each([['super_admin'], ['department_manager']])('a %s-only viewer (no admin role): wide read view AND the write affordance', async (role) => {
    expect(await flags([role])).toEqual({ write: true, read: true })
  })

  it('the literal admin role keeps both', async () => {
    expect(await flags(['admin'])).toEqual({ write: true, read: true })
  })

  it('a plain SA has neither the wide read view nor the write flag', async () => {
    const got = await flags(['sa'])
    expect(got.write).toBe(false)
    expect(got.read).toBe(false)
  })
})

describe("McDonald's exam summary: read scope wide, encoding follows the admin tier", () => {
  async function run(roles: string[]) {
    viewerRoles = roles; examArgs.current = null; scopeArgs.isAdmin = null
    await McdoExamSummary(sp)
    return examArgs.current as { isAdmin: boolean; canEdit: boolean; canManagePeriods: boolean } | null
  }

  it.each([['super_admin'], ['department_manager']])('a %s-only viewer (no admin role) reads every store, gets editable cells and the period control', async (role) => {
    expect(await run([role])).toMatchObject({ isAdmin: true, canEdit: true, canManagePeriods: true })
    expect(scopeArgs.isAdmin).toBe(true)
  })

  it('the literal admin role can edit and manage periods', async () => {
    expect(await run(['admin'])).toMatchObject({ isAdmin: true, canEdit: true, canManagePeriods: true })
  })

  it('a plain SA keeps editable cells but no wide scope', async () => {
    expect(await run(['sa'])).toMatchObject({ isAdmin: false, canEdit: true, canManagePeriods: false })
  })

  // The classification half mirrors requireSectionEdit / requireAdminSectionEdit: they narrow
  // only a classified admin; super admins and department managers bypass classification, so a
  // read-only reports-sa restriction cannot reach them.
  it('the literal admin role with a read-only reports-sa classification: no edit, no period control', async () => {
    sectionEditable = false
    expect(await run(['admin'])).toMatchObject({ canEdit: false, canManagePeriods: false })
  })

  it.each([['department_manager'], ['super_admin']])(
    'a %s who is also an SA keeps editing and managing periods under a read-only classification (they bypass classification, as the action does)',
    async (role) => {
      sectionEditable = false
      expect(await run([role, 'sa'])).toMatchObject({ isAdmin: true, canEdit: true, canManagePeriods: true })
    },
  )

  it.each([['super_admin'], ['department_manager']])('the CSV export gives an admin-tier viewer the wide scope', async (role) => {
    viewerRoles = [role]; scopeArgs.isAdmin = null
    try { await examSummaryExport(new Request('http://localhost/x')) } catch { /* past the scope decision */ }
    expect(scopeArgs.isAdmin).toBe(true)
  })
})

describe.each([['critical-incident list', () => CriticalIncidentList()], ['critical-incident detail', () => CriticalIncidentDetail({ params: Promise.resolve({ id: 'x-1' }), searchParams: Promise.resolve({}) })]] as const)('%s gate', (_n, runPage) => {
  const outcome = async (roles: string[]) => {
    viewerRoles = roles
    try { await runPage() } catch (e) { return e instanceof Error ? e.message : String(e) }
    return null
  }
  // Admission is proven by the post-gate data read having run, not just by the absence of a redirect.
  it.each([['super_admin'], ['department_manager'], ['supervisor']])('admits a %s: the page goes on to read its data', async (role) => {
    const got = await outcome([role])
    // null = the page ran to the end without a redirect or throw
    expect(got ?? '').not.toMatch(/^redirect /)
    expect(calls.some((c) => c.table === 'sa_critical_incidents')).toBe(true)
  })
  it('redirects a plain guard to /dashboard before any data read', async () => {
    expect(await outcome(['guard'])).toBe('redirect /dashboard')
    expect(calls.some((c) => c.table === 'sa_critical_incidents')).toBe(false)
  })
})

// Guard home: the admin "view as" picker and the ?as= route gate are pure reads (the
// hero and bottom bar are links, no server action is reachable), so the admin tier
// gets them by role tier. A plain guard sees only their own home; an SA is bounced.
describe('guard home ?as= picker', () => {
  const renderHome = async (roles: string[], as?: string) => {
    viewerRoles = roles
    return GuardHome({ searchParams: Promise.resolve(as ? { as } : {}) })
  }
  const hasPicker = (tree: unknown) => walk(tree, (el) => el.type === SubjectHomePicker) !== null

  it.each([['super_admin'], ['department_manager'], ['admin']])('a %s without the guard role gets the picker prompt', async (role) => {
    expect(hasPicker(await renderHome([role]))).toBe(true)
  })

  it.each([['super_admin'], ['department_manager']])('a %s can view a chosen guard via ?as=', async (role) => {
    expect(hasPicker(await renderHome([role], '11111111-2222-4333-8444-555555555555'))).toBe(true)
  })

  it('a plain guard gets no picker', async () => {
    // Own home: no employee record in the fake, so the page shows its own empty state, never the picker.
    expect(hasPicker(await renderHome(['guard']))).toBe(false)
  })

  it('an SA who is not a guard is sent to /dashboard', async () => {
    await expect(renderHome(['sa'])).rejects.toThrow('redirect /dashboard')
  })
})

// The site and company addresses of an incident's site: read for an admin's recipient preview only, and never part of the
// `incident` prop the client component receives.
describe('critical-incident detail: contact fields stay on the server', () => {
  const SITE = { id: 'd-1', name: 'Store One', client_id: 'c-1' }
  const CONTACTS = {
    id: 'd-1', client_id: 'c-1', email: 'site@client.example', client_email_recipients: null,
    clients: { client_email_recipients: ['to@client.example'], client_email_cc: ['cc@client.example'], client_email_bcc: ['bcc@client.example'] },
  }
  const show = async (roles: string[], contactRows: unknown[] = [CONTACTS]) => {
    viewerRoles = roles
    tableData = {
      sa_critical_incidents: { id: 'x-1', submitted_by: 'u-viewer', photo_urls: [], detachments: SITE },
      detachments: contactRows,
    }
    return CriticalIncidentDetail({ params: Promise.resolve({ id: 'x-1' }), searchParams: Promise.resolve({}) })
  }
  const contactRead = () => calls.some((c) => c.table === 'detachments' && c.method === 'select' && /email/.test(String(c.args[0])))

  it.each([['sa'], ['supervisor']])('a %s gets no contact field and no contact read happens', async (role) => {
    const props = propsOf(await show([role]), 'incident')!
    expect(props.incident.detachments).toEqual(SITE)
    expect(contactRead()).toBe(false)
  })

  it('an admin gets the recipient preview, and the incident prop still carries no contact field', async () => {
    const props = propsOf(await show(['admin']), 'incident')!
    expect(props.clientRecipients).toEqual(['to@client.example'])
    expect(props.incident.detachments).toEqual(SITE)
  })

  it('an admin page rejects when the contact read fails', async () => {
    await expect(show(['admin'], [])).rejects.toThrow('Could not load the report. Try again.')
  })
})
