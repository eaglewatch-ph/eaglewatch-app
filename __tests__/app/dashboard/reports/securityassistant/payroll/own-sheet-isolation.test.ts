// Owner decision 2026-10-01: cross-SA viewing on the SA's own payroll surfaces
// (sheet picker, print, stats roll-up, stats PDF) is admin-only. "Elevated" =
// an admin who can VIEW reports-admin; everyone else (SAs, field supervisors —
// every SA carries the supervisor role — and admins denied the section) is
// forced to their OWN record, resolved alias-aware (user_id OR linked_user_ids).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const redirect = vi.fn((url: string) => { throw new Error(`NEXT_REDIRECT:${url}`) })
vi.mock('next/navigation', () => ({ redirect: (u: string) => redirect(u), notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))
vi.mock('next/link', () => ({ default: () => null }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; isActive: boolean; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], isActive: true, managerClassifications: [], restrictions: new Set(), ...o,
})
const SUPERVISOR = mk({ roles: ['security_assistant', 'supervisor'] })
const ADMIN_VIEW = mk({ roles: ['admin'], isAdmin: true, classifications: ['operations'] })
const ADMIN_NO_VIEW = mk({
  roles: ['admin'], isAdmin: true, classifications: ['accounting'],
  restrictions: new Set(['accounting:reports-admin:all']),
})
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

// The employee id the signed-in account IS (alias-aware in the real helper).
let ownEmployeeId: string | null
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => (access ? { id: access.userId } : null)),
  findEmployeeIdForUser: vi.fn(async () => ownEmployeeId),
}))

// ── data ────────────────────────────────────────────────────────────────────
const ROSTER = [
  { position: 'Security Assistant', employees: { id: 'emp-1', full_name: 'Ana', user_id: 'someone-else', employee_type: 'sa' } },
  { position: 'Security Assistant', employees: { id: 'emp-2', full_name: 'Ben', user_id: 'user-9', employee_type: 'sa' } },
  { position: 'Security Assistant', employees: { id: 'emp-3', full_name: 'Cy', user_id: null, employee_type: 'sa' } },
]
const PERIOD = { id: 'p1', period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' }
let tables: Record<string, unknown>
let singles: Record<string, unknown>
let failTables: Set<string>
let failSingles: Set<string>
// Tables whose single/maybeSingle read REJECTS (a thrown fetch), unlike failSingles' resolved { error }.
let throwSingles: Set<string> = new Set()
// Every .eq() the page issued, per table — to prove the DMC read is scoped by SA + window.
let eqLog: { table: string; col: string; val: unknown }[]
// Every table the page opened with .from(), in call order — to prove which reads are concurrent / not repeated.
let fromLog: string[]
function query(table: string): any {
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') return (res: (v: unknown) => void) => res(failTables.has(table) ? { data: null, error: { message: 'boom' } } : { data: tables[table] ?? [], error: null })
      if (p === 'eq') return (col: string, val: unknown) => { eqLog.push({ table, col, val }); return proxy }
      if (p === 'single' || p === 'maybeSingle') return async () => (throwSingles.has(table) ? (() => { throw new Error('fetch failed') })() : failSingles.has(table) ? { data: null, error: { message: 'boom' } } : { data: singles[table] ?? null, error: null })
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (t: string) => { fromLog.push(t); return query(t) },
    auth: { getUser: async () => ({ data: { user: access ? { id: access.userId } : null } }) },
  })),
}))

const grid = vi.fn<(...a: any[]) => Promise<any>>(async () => { throw new Error('STOP_GRID') })
vi.mock('@/lib/sa-payroll/grid-builder', () => ({ buildSAPayrollGrid: (...a: unknown[]) => grid(...a) }))
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<object>()), readSaPeriods: vi.fn(async () => ({ ok: true, periods: [PERIOD] })) }))
vi.mock('@/lib/sa-payroll/coverup-reviews', async (orig) => ({ ...(await orig<object>()), getCoverupReviews: vi.fn(async () => new Map()) }))
const ledgers = vi.fn<(...a: any[]) => Promise<any>>(async () => { throw new Error('STOP_LEDGER') })
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: async (...a: unknown[]) => ({ ledgers: await ledgers(...a), incompleteSaIds: [], settingsFallback: false }), loadSaPayrollLedgersForPairs: vi.fn() , saLedgerPairKey: vi.fn() }))
vi.mock('@/lib/sa-payroll/settings', () => ({ getSaPayrollLedgerSettings: vi.fn(async () => ({})), getIdleAnomalyPct: vi.fn(async () => 60) }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn(async () => Buffer.from('pdf')) }))
vi.mock('@/lib/dashboard/export/pdf/SaPayrollStatsPdf', () => ({ SaPayrollStatsPdf: () => null }))
vi.mock('@/lib/pdf/error-response', () => ({ pdfErrorResponse: (_p: string, e: unknown) => { throw e } }))
// "Reviewed by" wiring on the print page: the service-role client and the day-reviews read are spied, never real.
const adminClient = vi.fn(() => ({ from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) }))
vi.mock('@/lib/supabase/admin', async (orig) => ({ ...(await orig<object>()), hasAdminClient: () => true, createAdminClient: () => adminClient() }))
const loadReviews = vi.fn<(...a: any[]) => Promise<any[]>>(async () => [])
vi.mock('@/lib/sa-payroll/day-reviews-read', async (orig) => ({ ...(await orig<object>()), loadDayReviewsForDmc: (...a: unknown[]) => loadReviews(...a) }))

import SheetPage from '@/app/dashboard/reports/securityassistant/payroll/page'
import StatsPage from '@/app/dashboard/reports/securityassistant/payroll/stats/page'
import PrintPage from '@/app/dashboard/reports/securityassistant/payroll/print/page'
import { GET as pdfGET } from '@/app/dashboard/reports/securityassistant/payroll/stats/export-pdf/route'

let legacyRoles: string[] = []
function setViewer(a: Access | null, own: string | null) {
  access = a; ownEmployeeId = own; legacyRoles = a?.roles ?? []
  singles.profiles = { roles: legacyRoles }
}
const gridSa = () => (grid.mock.calls[0]?.[1] as { saId: string } | undefined)?.saId
const ledgerSaIds = () => (ledgers.mock.calls[0]?.[1] as { saIds: string[] } | undefined)?.saIds
const text = (x: unknown) => JSON.stringify(x)

beforeEach(() => {
  redirect.mockClear(); grid.mockClear(); ledgers.mockClear(); adminClient.mockClear(); loadReviews.mockClear()
  tables = { detachment_supervisors: ROSTER, payroll_periods: [PERIOD] }
  singles = {}
  failTables = new Set()
  failSingles = new Set()
  throwSingles = new Set()
  eqLog = []
  fromLog = []
  setViewer(SUPERVISOR, 'emp-2')
})

describe('SA payroll sheet (?sa= picker)', () => {
  it('non-admin supervisor with ?sa=other is forced to their OWN sheet', async () => {
    await expect(SheetPage({ searchParams: Promise.resolve({ sa: 'emp-1' }) })).rejects.toThrow('STOP_GRID')
    expect(gridSa()).toBe('emp-2')
  })
  it('an SA with a LINKED login (user_id is someone else) resolves to their own record', async () => {
    setViewer(SUPERVISOR, 'emp-3') // alias-aware resolution says this account IS emp-3 (user_id is null on that row)
    await expect(SheetPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('STOP_GRID')
    expect(gridSa()).toBe('emp-3')
  })
  it('a user with no SA record gets the no-record state, never saList[0]', async () => {
    setViewer(SUPERVISOR, null)
    const out = text(await SheetPage({ searchParams: Promise.resolve({ sa: 'emp-3' }) }))
    expect(out).toContain('No Security Assistant record')
    expect(grid).not.toHaveBeenCalled()
  })
  it('an admin with reports-admin view may pick another SA', async () => {
    setViewer(ADMIN_VIEW, null)
    await expect(SheetPage({ searchParams: Promise.resolve({ sa: 'emp-3' }) })).rejects.toThrow('STOP_GRID')
    expect(gridSa()).toBe('emp-3')
  })
  it('an admin WITHOUT view is treated like a non-elevated user (self only)', async () => {
    setViewer(ADMIN_NO_VIEW, 'emp-2')
    await expect(SheetPage({ searchParams: Promise.resolve({ sa: 'emp-3' }) })).rejects.toThrow('STOP_GRID')
    expect(gridSa()).toBe('emp-2')
  })
})

describe('SA payroll stats page (roll-up)', () => {
  it('non-admin supervisor gets ONLY their own record, even with ?sa=other', async () => {
    await expect(StatsPage({ searchParams: Promise.resolve({ sa: 'emp-1' }) })).rejects.toThrow('STOP_LEDGER')
    expect(ledgerSaIds()).toEqual(['emp-2'])
  })
  it('a linked-login SA resolves to their own record', async () => {
    setViewer(SUPERVISOR, 'emp-3')
    await expect(StatsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('STOP_LEDGER')
    expect(ledgerSaIds()).toEqual(['emp-3'])
  })
  it('no SA record: no-record state, no ledger read', async () => {
    setViewer(SUPERVISOR, null)
    expect(text(await StatsPage({ searchParams: Promise.resolve({}) }))).toContain('No Security Assistant record')
    expect(ledgers).not.toHaveBeenCalled()
  })
  it('an admin with view gets the all-SA roll-up', async () => {
    setViewer(ADMIN_VIEW, null)
    await expect(StatsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('STOP_LEDGER')
    expect(ledgerSaIds()).toEqual(['emp-1', 'emp-2', 'emp-3'])
  })
  it('an admin WITHOUT view is self-only', async () => {
    setViewer(ADMIN_NO_VIEW, 'emp-2')
    await expect(StatsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('STOP_LEDGER')
    expect(ledgerSaIds()).toEqual(['emp-2'])
  })
})

describe('SA payroll print', () => {
  const DMC = (sa: string) => ({
    id: 'dmc-x', sa_id: sa, review_status: 'pending', submitted_at: null,
    employees: { full_name: 'N' }, payroll_periods: { period_code: 'P1', start_date: PERIOD.start_date, end_date: PERIOD.end_date },
  })
  it('?dmc= of ANOTHER SA is refused for a non-admin, nothing built', async () => {
    singles.sa_payroll_dmcs = DMC('emp-1')
    const out = text(await PrintPage({ searchParams: Promise.resolve({ dmc: 'dmc-x' }) }))
    expect(out).toMatch(/not found/i)
    expect(grid).not.toHaveBeenCalled()
  })
  it('?dmc= of their OWN DMC prints', async () => {
    singles.sa_payroll_dmcs = DMC('emp-2')
    await expect(PrintPage({ searchParams: Promise.resolve({ dmc: 'dmc-x' }) })).rejects.toThrow('STOP_GRID')
    expect(gridSa()).toBe('emp-2')
  })
  it('?sa=other&period= (the no-row fallback) is refused for a non-admin', async () => {
    singles.payroll_periods = PERIOD
    const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-1', period: 'p1' }) }))
    expect(out).toMatch(/not authori[sz]ed|not found/i)
    expect(grid).not.toHaveBeenCalled()
  })
  it('a linked-login SA may print ?sa=<own id>&period=', async () => {
    setViewer(SUPERVISOR, 'emp-3')
    singles.payroll_periods = PERIOD
    await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-3', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
  })
  it('an admin with view may print any SA, by dmc or by sa+period', async () => {
    setViewer(ADMIN_VIEW, null)
    singles.sa_payroll_dmcs = DMC('emp-1')
    await expect(PrintPage({ searchParams: Promise.resolve({ dmc: 'dmc-x' }) })).rejects.toThrow('STOP_GRID')
    grid.mockClear(); singles.sa_payroll_dmcs = null; singles.payroll_periods = PERIOD
    await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-3', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
    expect(gridSa()).toBe('emp-3')
  })
  it('an admin WITHOUT view cannot print another SA', async () => {
    setViewer(ADMIN_NO_VIEW, 'emp-2')
    singles.sa_payroll_dmcs = DMC('emp-1')
    expect(text(await PrintPage({ searchParams: Promise.resolve({ dmc: 'dmc-x' }) }))).toMatch(/not found/i)
    expect(grid).not.toHaveBeenCalled()
  })
})

describe('SA payroll print: "Reviewed by" wiring', () => {
  const DMC = (sa: string) => ({
    id: 'dmc-x', sa_id: sa, review_status: 'pending', reviewer_id: null, submitted_at: null,
    employees: { full_name: 'N' }, payroll_periods: { period_code: 'P1', start_date: PERIOD.start_date, end_date: PERIOD.end_date },
  })
  const props = (el: unknown) => (el as { props: Record<string, unknown> }).props
  it('an SA printing their own sheet gets no reviewers prop; no service-role client is built and the reviews are never read', async () => {
    singles.sa_payroll_dmcs = DMC('emp-2')
    grid.mockResolvedValueOnce({})
    const el = await PrintPage({ searchParams: Promise.resolve({ dmc: 'dmc-x' }) })
    expect(props(el).reviewers).toBeUndefined()
    expect(loadReviews).not.toHaveBeenCalled()
    expect(adminClient).not.toHaveBeenCalled()
  })
  it('an admin with view gets the reviewers record (the reviews are read for that DMC)', async () => {
    setViewer(ADMIN_VIEW, null)
    singles.sa_payroll_dmcs = DMC('emp-1')
    grid.mockResolvedValueOnce({})
    const el = await PrintPage({ searchParams: Promise.resolve({ dmc: 'dmc-x' }) })
    expect(props(el).reviewers).toEqual({})
    expect(loadReviews).toHaveBeenCalledTimes(1)
    expect(loadReviews.mock.calls[0][1]).toBe('dmc-x')
  })
})

describe('SA payroll stats PDF (all-SA document)', () => {
  const req = () => new Request('http://x/stats/export-pdf?period=p1')
  beforeEach(() => {
    singles.payroll_periods = PERIOD
    ledgers.mockImplementation(async (_c: unknown, a: any) => new Map(a.saIds.map((id: string) => [id, {
      totals: {}, duties: [], coverUps: [], activities: [],
    }])))
  })
  it('refuses a non-admin supervisor with 403', async () => {
    expect((await pdfGET(req())).status).toBe(403)
    expect(ledgers).not.toHaveBeenCalled()
  })
  it('refuses an admin without reports-admin view', async () => {
    setViewer(ADMIN_NO_VIEW, null)
    expect((await pdfGET(req())).status).toBe(403)
  })
  it('an admin with view is not refused', async () => {
    setViewer(ADMIN_VIEW, null)
    const r = await pdfGET(req()).catch(() => null)
    expect(r === null || r.status !== 403).toBe(true)
    expect(ledgers).toHaveBeenCalled()
  })
  it('signed out gets 401', async () => {
    access = null
    expect((await pdfGET(req())).status).toBe(401)
  })
})

// The roster used to be serialised into the RSC payload for EVERY viewer (the
// picker is merely hidden), leaking every SA's name and auth user_id.
describe('SA sheet: props handed to the client carry no other SA for a non-elevated user', () => {
  const FAKE_GRID = { ledger: { coverUps: [], totals: {}, dayOffs: [], openDuties: [] }, dailyLedger: {} }
  function find(node: any, pred: (p: any) => boolean): any {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
    if (node.props && pred(node.props)) return node
    return node.props ? find(node.props.children, pred) : null
  }
  beforeEach(() => { grid.mockReset(); grid.mockImplementation(async () => FAKE_GRID) })

  it('non-elevated: PickerBar gets only their own entry, and no auth user_id anywhere in the tree', async () => {
    const tree = await SheetPage({ searchParams: Promise.resolve({ sa: 'emp-1' }) })
    const picker = find(tree, (p) => 'showSaPicker' in p)?.props
    expect(picker.showSaPicker).toBe(false)
    expect(picker.saList.map((s: { id: string }) => s.id)).toEqual(['emp-2'])
    const json = JSON.stringify(tree)
    for (const leaked of ['Ana', 'Cy', 'someone-else', 'user-9', 'emp-1', 'emp-3']) expect(json).not.toContain(leaked)
  })
  it('non-elevated with no own record gets the notice, no roster at all', async () => {
    setViewer(SUPERVISOR, null)
    const json = JSON.stringify(await SheetPage({ searchParams: Promise.resolve({}) }))
    for (const leaked of ['Ana', 'Ben', 'Cy', 'user-9']) expect(json).not.toContain(leaked)
  })
  it('elevated admin still gets the full picker list (ids + names, never auth user_ids)', async () => {
    setViewer(ADMIN_VIEW, null)
    const tree = await SheetPage({ searchParams: Promise.resolve({ sa: 'emp-3' }) })
    const picker = find(tree, (p) => 'showSaPicker' in p)?.props
    expect(picker.showSaPicker).toBe(true)
    expect(picker.saList.map((s: { id: string }) => s.id)).toEqual(['emp-1', 'emp-2', 'emp-3'])
    expect(JSON.stringify(tree)).not.toMatch(/someone-else|user-9/)
  })
})

describe('SA sheet: lock + Withdraw control', () => {
  const FAKE_GRID = { ledger: { coverUps: [], totals: {}, dayOffs: [], openDuties: [] }, dailyLedger: {} }
  function find(node: any, pred: (p: any) => boolean): any {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
    if (node.props && pred(node.props)) return node
    return node.props ? find(node.props.children, pred) : null
  }
  beforeEach(() => { grid.mockReset(); grid.mockImplementation(async () => FAKE_GRID) })
  // The sheet reads its DMC by WINDOW (a list query, not a single-row read).
  const row = (o: Record<string, unknown>) => ({ id: 'dmc-2', payroll_period_id: 'p1', review_status: 'pending', submitted_at: null, reviewer_notes: null, reviewed_at: null, created_at: '2026-05-01T00:00:00Z', ...o })
  const dmc = (o: Record<string, unknown>) => { tables.sa_payroll_dmcs = [row(o)] }
  const render = (sa?: string) => SheetPage({ searchParams: Promise.resolve(sa ? { sa } : {}) })

  it('own submitted-pending DMC: grid locked and a Withdraw button for the owner', async () => {
    dmc({ submitted_at: '2026-05-16T00:00:00Z' })
    const tree = await render()
    expect(find(tree, (p) => 'locked' in p && 'payrollDmcId' in p)?.props.locked).toBe(true)
    expect(find(tree, (p) => p.payrollDmcId === 'dmc-2' && Object.keys(p).length === 1)).toBeTruthy()
  })
  it('draft: unlocked, no Withdraw', async () => {
    dmc({})
    const tree = await render()
    expect(find(tree, (p) => 'locked' in p && 'payrollDmcId' in p)?.props.locked).toBe(false)
    expect(find(tree, (p) => p.payrollDmcId === 'dmc-2' && Object.keys(p).length === 1)).toBeNull()
  })
  it('approved: locked, no Withdraw', async () => {
    dmc({ review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z' })
    const tree = await render()
    expect(find(tree, (p) => 'locked' in p && 'payrollDmcId' in p)?.props.locked).toBe(true)
    expect(find(tree, (p) => p.payrollDmcId === 'dmc-2' && Object.keys(p).length === 1)).toBeNull()
  })
  it('denied: unlocked (matches the server), no Withdraw', async () => {
    dmc({ review_status: 'denied', submitted_at: '2026-05-16T00:00:00Z' })
    const tree = await render()
    expect(find(tree, (p) => 'locked' in p && 'payrollDmcId' in p)?.props.locked).toBe(false)
    expect(find(tree, (p) => p.payrollDmcId === 'dmc-2' && Object.keys(p).length === 1)).toBeNull()
  })
  it("an admin viewing another SA's submitted DMC gets no Withdraw (they use send back)", async () => {
    setViewer(ADMIN_VIEW, null)
    dmc({ submitted_at: '2026-05-16T00:00:00Z' })
    const tree = await render('emp-3')
    expect(find(tree, (p) => p.payrollDmcId === 'dmc-2' && Object.keys(p).length === 1)).toBeNull()
  })

  it("reads the DMC by SA + the period's WINDOW, never by payroll_period_id, for the SA being viewed", async () => {
    dmc({})
    await render()
    const reads = eqLog.filter((e) => e.table === 'sa_payroll_dmcs')
    expect(reads).toEqual([
      { table: 'sa_payroll_dmcs', col: 'sa_id', val: 'emp-2' },
      { table: 'sa_payroll_dmcs', col: 'payroll_periods.start_date', val: PERIOD.start_date },
      { table: 'sa_payroll_dmcs', col: 'payroll_periods.end_date', val: PERIOD.end_date },
    ])
  })
  it('twin DMC rows for the window: the submitted one is shown (locked), not the draft', async () => {
    tables.sa_payroll_dmcs = [
      row({ id: 'dmc-draft', payroll_period_id: 'p1-twin' }),
      row({ id: 'dmc-sub', submitted_at: '2026-05-16T00:00:00Z' }),
    ]
    const tree = await render()
    const g = find(tree, (p) => 'locked' in p && 'payrollDmcId' in p)?.props
    expect(g.payrollDmcId).toBe('dmc-sub')
    expect(g.locked).toBe(true)
  })
  it('a FAILED DMC read locks the grid and says so, never a fake unlocked Draft', async () => {
    failTables.add('sa_payroll_dmcs')
    const tree = await render()
    const g = find(tree, (p) => 'locked' in p && 'payrollDmcId' in p)?.props
    expect(g.locked).toBe(true)
    expect(g.payrollDmcId).toBeNull()
    expect(JSON.stringify(tree)).toContain('load this period')
  })
  it('a good read shows no load-failure banner', async () => {
    dmc({})
    expect(JSON.stringify(await render())).not.toContain('load this period')
  })
})

// Print, stats and the stats PDF resolve the SA's DMC by WINDOW (SA + start + end),
// not by payroll_period_id — every window exists twice in payroll_periods.
describe('print / stats / stats PDF: DMC resolved by window', () => {
  const dmcRow = (o: Record<string, unknown>) => ({
    id: 'dmc-x', sa_id: 'emp-1', payroll_period_id: 'p1', review_status: 'pending', submitted_at: null,
    reviewer_notes: null, reviewed_at: null, created_at: '2026-05-01T00:00:00Z',
    payroll_periods: { start_date: PERIOD.start_date, end_date: PERIOD.end_date }, ...o,
  })
  const dmcReads = () => eqLog.filter((e) => e.table === 'sa_payroll_dmcs')
  const WINDOW_EQ = [
    { table: 'sa_payroll_dmcs', col: 'payroll_periods.start_date', val: PERIOD.start_date },
    { table: 'sa_payroll_dmcs', col: 'payroll_periods.end_date', val: PERIOD.end_date },
  ]
  function find(node: any, pred: (p: any) => boolean): any {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
    if (node.props && pred(node.props)) return node
    return node.props ? find(node.props.children, pred) : null
  }
  const emptyLedgers = () => ledgers.mockImplementation(async (_c: unknown, a: any) => new Map(a.saIds.map((id: string) => [id, {
    totals: {}, duties: [], coverUps: [], activities: [],
  }])))
  // Twin rows for emp-1 (draft under the twin period id, submitted under the selected one) + emp-2 approved.
  const TWINS = () => [
    dmcRow({ id: 'd-draft', payroll_period_id: 'p1-twin' }),
    dmcRow({ id: 'd-sub', submitted_at: '2026-05-16T00:00:00Z' }),
    dmcRow({ id: 'd-ok', sa_id: 'emp-2', review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z' }),
  ]

  describe('print ?sa=&period=', () => {
    beforeEach(() => {
      singles.payroll_periods = PERIOD
      grid.mockReset(); grid.mockImplementation(async () => { throw new Error('STOP_GRID') })
    })

    it('finds the DMC under the twin period id by window and prints the row it holds', async () => {
      tables.sa_payroll_dmcs = [dmcRow({ id: 'dmc-twin', sa_id: 'emp-2', payroll_period_id: 'p1-twin' })]
      singles.sa_payroll_dmcs = { ...dmcRow({ id: 'dmc-twin', sa_id: 'emp-2', payroll_period_id: 'p1-twin' }), employees: { full_name: 'Ben' }, payroll_periods: { ...PERIOD } }
      await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
      // dmcId is passed → the twin's overrides are loaded, not "no overrides".
      expect(grid.mock.calls[0][1]).toMatchObject({ saId: 'emp-2', dmcId: 'dmc-twin' })
      expect(dmcReads()).toEqual(expect.arrayContaining([
        { table: 'sa_payroll_dmcs', col: 'sa_id', val: 'emp-2' }, ...WINDOW_EQ,
      ]))
      expect(dmcReads().map((e) => e.col)).not.toContain('payroll_period_id')
    })
    it('no DMC in the window: still prints from the period with no overrides (dmcId null)', async () => {
      tables.sa_payroll_dmcs = []
      await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
      expect(grid.mock.calls[0][1]).toMatchObject({ saId: 'emp-2', dmcId: null })
    })
    it('no DMC in the window: ONE payroll_periods read per render (the null-DMC branch reuses the window lookup\'s period row), and the SA name is still read', async () => {
      tables.sa_payroll_dmcs = []
      singles.payroll_periods = { ...PERIOD }
      singles.employees = { full_name: 'Ben Rodel' }
      const out = await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) }).catch((e) => e)
      expect((out as Error).message).toBe('STOP_GRID')
      expect(fromLog.filter((t) => t === 'payroll_periods')).toHaveLength(1)
      expect(grid.mock.calls[0][1]).toMatchObject({ saId: 'emp-2', startDate: PERIOD.start_date, endDate: PERIOD.end_date, dmcId: null })
      expect(fromLog.filter((t) => t === 'employees')).toHaveLength(1)
    })
    it('no DMC in the window: the employees name read is issued together with the grid build (already started when it runs), not after', async () => {
      tables.sa_payroll_dmcs = []
      const loggedAtGridCall: string[][] = []
      grid.mockImplementation(async () => { loggedAtGridCall.push([...fromLog]); throw new Error('STOP_GRID') })
      await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
      expect(loggedAtGridCall[0]).toContain('employees')
    })
    it('the window read FOUND a DMC: the SA name comes from the DMC row and NO employees read is issued', async () => {
      tables.sa_payroll_dmcs = [dmcRow({ id: 'dmc-twin', sa_id: 'emp-2', payroll_period_id: 'p1-twin' })]
      singles.sa_payroll_dmcs = { ...dmcRow({ id: 'dmc-twin', sa_id: 'emp-2', payroll_period_id: 'p1-twin' }), employees: { full_name: 'Ben' }, payroll_periods: { ...PERIOD } }
      await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
      expect(grid.mock.calls[0][1]).toMatchObject({ dmcId: 'dmc-twin' })
      expect(fromLog).not.toContain('employees')
    })
    it('a THROWN employees name read degrades to the generic label: the grid is still built, the page does not reject', async () => {
      tables.sa_payroll_dmcs = []
      throwSingles.add('employees')
      await expect(PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) })).rejects.toThrow('STOP_GRID')
      expect(grid.mock.calls[0][1]).toMatchObject({ saId: 'emp-2', dmcId: null })
    })
    it('a THROWN employees read on an early-return path (window lookup failed) is never an unhandled rejection', async () => {
      failTables.add('sa_payroll_dmcs')
      throwSingles.add('employees')
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => { unhandled.push(e) }
      process.on('unhandledRejection', onUnhandled)
      try {
        const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) }))
        expect(out).toContain('load this DMC')
        await new Promise((r) => setTimeout(r, 20))
        expect(unhandled).toEqual([])
      } finally { process.off('unhandledRejection', onUnhandled) }
    })
    it("another SA's ?sa=&period= (not authorised) never reads their name", async () => {
      tables.sa_payroll_dmcs = []
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-1', period: 'p1' }) }))
      expect(out).toContain('Not authorised')
      expect(fromLog).not.toContain('employees')
    })
    it('the window read FOUND a DMC but the by-id re-fetch ERRORS: error state, never a dmcId-null print', async () => {
      tables.sa_payroll_dmcs = [dmcRow({ id: 'dmc-twin', sa_id: 'emp-2' })]
      failSingles.add('sa_payroll_dmcs')
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) }))
      expect(out).toContain('load this DMC')
      expect(grid).not.toHaveBeenCalled()
    })
    it('the window read FOUND a DMC but the by-id re-fetch returns NO row: error state, never a dmcId-null print', async () => {
      tables.sa_payroll_dmcs = [dmcRow({ id: 'dmc-twin', sa_id: 'emp-2' })]
      singles.sa_payroll_dmcs = null
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) }))
      expect(out).toContain('load this DMC')
      expect(grid).not.toHaveBeenCalled()
    })
    it("non-admin + another SA's ?sa=&period= with no DMC: Not authorised, grid never built", async () => {
      tables.sa_payroll_dmcs = []
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-1', period: 'p1' }) }))
      expect(out).toContain('Not authorised')
      expect(grid).not.toHaveBeenCalled()
    })
    it("non-admin + another SA's ?sa=&period= where a DMC exists: reads like a missing one, grid never built", async () => {
      tables.sa_payroll_dmcs = [dmcRow({ id: 'dmc-other', sa_id: 'emp-1' })]
      singles.sa_payroll_dmcs = { ...dmcRow({ id: 'dmc-other', sa_id: 'emp-1' }), employees: { full_name: 'Ana' }, payroll_periods: { ...PERIOD } }
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-1', period: 'p1' }) }))
      expect(out).toMatch(/not found/i)
      expect(out).not.toContain('Ana')
      expect(grid).not.toHaveBeenCalled()
    })
    it('the payroll_periods window lookup ERRORS: error state, never a Draft / no-overrides print', async () => {
      tables.sa_payroll_dmcs = [dmcRow({ id: 'dmc-twin', sa_id: 'emp-2' })]
      failSingles.add('payroll_periods')
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) }))
      expect(out).toContain('load this DMC')
      expect(grid).not.toHaveBeenCalled()
    })
    it('a FAILED DMC read shows the error state — never a Draft / no-overrides print', async () => {
      failTables.add('sa_payroll_dmcs')
      const out = text(await PrintPage({ searchParams: Promise.resolve({ sa: 'emp-2', period: 'p1' }) }))
      expect(out).toContain('load this DMC')
      expect(grid).not.toHaveBeenCalled()
    })
  })

  describe('stats page', () => {
    beforeEach(() => { setViewer(ADMIN_VIEW, null); emptyLedgers() })
    const statusByName = (tree: unknown) =>
      Object.fromEntries((find(tree, (p) => Array.isArray(p.rows) && 'trends' in p)?.props.rows as { saId: string; reviewStatus: string }[])
        .map((r) => [r.saId, r.reviewStatus]))

    it('shows the submitted twin (not the draft) and reads by window, not payroll_period_id', async () => {
      tables.sa_payroll_dmcs = TWINS()
      const tree = await StatsPage({ searchParams: Promise.resolve({}) })
      expect(statusByName(tree)).toEqual({ 'emp-1': 'submitted', 'emp-2': 'approved', 'emp-3': 'draft' })
      expect(dmcReads()).toEqual(expect.arrayContaining(WINDOW_EQ))
      expect(dmcReads().map((e) => e.col)).not.toContain('payroll_period_id')
    })
    it('a FAILED DMC read: every SA is "unknown" (never draft) and a visible warning shows; the failure is logged', async () => {
      failTables.add('sa_payroll_dmcs')
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      const tree = await StatsPage({ searchParams: Promise.resolve({}) })
      expect(statusByName(tree)).toEqual({ 'emp-1': 'unknown', 'emp-2': 'unknown', 'emp-3': 'unknown' })
      expect(text(tree)).toContain("Couldn't load payroll statuses")
      expect(err).toHaveBeenCalledWith(expect.stringContaining('window DMC batch read failed'), expect.anything())
      err.mockRestore()
    })
    it('a good read shows no status warning', async () => {
      tables.sa_payroll_dmcs = TWINS()
      expect(text(await StatsPage({ searchParams: Promise.resolve({}) }))).not.toContain("Couldn't load payroll statuses")
    })
  })

  describe('stats PDF', () => {
    const req = () => new Request('http://x/stats/export-pdf?period=p1')
    const pdfRows = async () => {
      const { renderToBuffer } = await import('@react-pdf/renderer')
      const el = (renderToBuffer as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as { props: { rows: { name: string; status: string }[] } }
      return Object.fromEntries(el.props.rows.map((r) => [r.name, r.status]))
    }
    const pdfWarning = async () => {
      const { renderToBuffer } = await import('@react-pdf/renderer')
      const el = (renderToBuffer as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as { props: { warning?: string } }
      return el.props.warning
    }
    beforeEach(() => {
      setViewer(ADMIN_VIEW, null); singles.payroll_periods = PERIOD; emptyLedgers()
    })

    it('Title Case status from the submitted twin, read by window', async () => {
      tables.sa_payroll_dmcs = TWINS()
      expect((await pdfGET(req())).status).toBe(200)
      expect(await pdfRows()).toEqual({ Ana: 'Submitted', Ben: 'Approved', Cy: 'Draft' })
      expect(dmcReads()).toEqual(expect.arrayContaining(WINDOW_EQ))
      expect(dmcReads().map((e) => e.col)).not.toContain('payroll_period_id')
    })
    it('a FAILED DMC read: every SA is "Unknown" (never Draft) and the PDF carries a warning line', async () => {
      failTables.add('sa_payroll_dmcs')
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      expect((await pdfGET(req())).status).toBe(200)
      expect(await pdfRows()).toEqual({ Ana: 'Unknown', Ben: 'Unknown', Cy: 'Unknown' })
      expect(await pdfWarning()).toContain("Couldn't load payroll statuses")
      err.mockRestore()
    })
    it('a good read carries no PDF warning', async () => {
      tables.sa_payroll_dmcs = TWINS()
      await pdfGET(req())
      expect(await pdfWarning()).toBeUndefined()
    })
  })
})
