import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { buildSaScopeOr } from '@/lib/uir/queue-filters'
import { scopeOrWithCovered } from '@/lib/uir/coverage-scope'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'

const createClient = vi.hoisted(() => vi.fn())
const requireSaOrAdminPage = vi.hoisted(() => vi.fn())
const requireSectionViewPage = vi.hoisted(() => vi.fn())
const getAdminAccess = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage }))
// The real canViewSection decides; only the access read is controlled.
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess }))
vi.mock('@/components/nav/BackLink', () => ({ BackLink: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/reports/ReportStatusBadge', () => ({ default: () => null }))
vi.mock('../GuardCoachingSection', () => ({ GuardCoachingSection: () => null }))
// Calendar plumbing: the section scope, coverage windows, request clock and the by-day RPC are all controlled here.
type UirCall = { kind: 'head' | 'lean' | 'list' | 'sites'; select: string; ops: Array<[string, ...unknown[]]> }
const h = vi.hoisted(() => ({
  nowMs: 0,
  tables: {} as Record<string, unknown[]>,
  dutyFails: false,
  scope: { ok: true as boolean, scope: { clientId: 'c1', isCatchAll: false, excludedClientIds: [] as string[], storeIds: ['st-own'], detachmentIds: ['det-own'], clientStoreIdsAll: ['st-own', 'st-all'], clientDetachmentIdsAll: ['det-own', 'det-cov', 'det-all'] } },
  windows: [] as Array<{ detachmentId: string; from: string; until: string }>,
  windowsOk: true,
  windowReads: 0,
  byDay: (_a: Record<string, unknown>): { data: unknown[] | null; error: unknown } => ({ data: [], error: null }),
  rpcs: [] as Array<Record<string, unknown>>,
  serviceRpcs: [] as Array<Record<string, unknown>>,
  // Which client each by-day RPC went through, and anything else the service-role client was asked for (#405).
  rpcVia: [] as Array<'session' | 'service'>,
  // The service-role answer when it differs from the session's (null: the same).
  serviceByDay: null as null | ((a: Record<string, unknown>) => { data: unknown[] | null; error: unknown }),
  serviceOther: [] as string[],
  hasAdmin: true,
  scopeCalls: [] as unknown[][],
  // guard_uirs: every query is recorded; `uir` answers it (kind: a head count, the lean read, or the table's list).
  uirCalls: [] as UirCall[],
  uir: (_c: UirCall): { data?: unknown[] | null; count?: number | null; error?: unknown } => ({ data: [], count: 0, error: null }),
  employee: { data: { id: 'g', full_name: 'Guard One', guard_code: 'G-1' } as unknown, error: null as unknown },
}))
vi.mock('@/lib/uir/scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/uir/scope')>()),
  resolveClientUirScopeChecked: async (...a: unknown[]) => { h.scopeCalls.push(a); return h.scope },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    if (!h.hasAdmin) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
    return {
      from: (t: string) => { h.serviceOther.push(t); throw new Error(`service-role read of ${t}`) },
      rpc: (name: string, args: Record<string, unknown>) => {
        if (name !== 'uir_shortfall_by_day') { h.serviceOther.push(name); throw new Error(`service-role rpc ${name}`) }
        h.serviceRpcs.push(args); h.rpcVia.push('service')
        return Promise.resolve((h.serviceByDay ?? h.byDay)(args))
      },
    }
  },
}))
vi.mock('@/lib/coverage-windows', () => ({
  loadViewerCoverageWindows: async () => { h.windowReads++; return h.windowsOk ? { ok: true, windows: h.windows } : { ok: false } },
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => h.nowMs,
  getRequestTodayPHT: () => new Date(h.nowMs + 8 * 3600_000).toISOString().slice(0, 10),
}))

import GuardUirHistoryPage from '../page'

const GOOD = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
function stubClient() {
  const builder = (table: string) => {
    const b: Record<string, unknown> = {}
    if (table === 'guard_uirs') {
      const c: UirCall = { kind: 'list', select: '', ops: [] }
      h.uirCalls.push(c)
      const answer = () => h.uir(c)
      for (const m of ['eq', 'is', 'order', 'or', 'in', 'gte', 'lt']) b[m] = (...a: unknown[]) => { c.ops.push([m, ...a]); return b }
      b.select = (cols: string, opts?: { head?: boolean }) => {
        c.select = cols
        c.kind = opts?.head ? 'head' : cols.includes('uir_ref') ? 'list' : cols === 'id, detachment_id' ? 'sites' : 'lean'
        return b
      }
      b.range = (from: number, to: number) => { c.ops.push(['range', from, to]); return Promise.resolve({ ...answer(), status: 200 }) }
      b.then = (res: (v: unknown) => unknown) => Promise.resolve(answer()).then(res)
      return b
    }
    for (const m of ['select', 'eq', 'is', 'order', 'limit', 'or']) b[m] = () => b
    b.range = () => Promise.resolve(table === 'v_uir_duty_day' && h.dutyFails
      ? { data: null, error: { code: '57014' }, status: 500 }
      : { data: h.tables[table] ?? [], error: null, status: 200 })
    b.maybeSingle = () => Promise.resolve(h.employee)
    b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: h.tables[table] ?? [] }).then(res)
    return b
  }
  return {
    from: (t: string) => builder(t),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === 'uir_shortfall_by_day') { h.rpcs.push(args); h.rpcVia.push('session') }
      return Promise.resolve(h.byDay(args))
    },
  }
}
const call = (guardId: string, sp: Record<string, string | undefined> = {}) =>
  GuardUirHistoryPage({ params: Promise.resolve({ guardId }), searchParams: Promise.resolve(sp) })

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionViewPage.mockResolvedValue(undefined)
  requireSaOrAdminPage.mockResolvedValue({ isAdmin: true, roles: [], headClientIds: [], ownStoreIds: [], ownDetachmentIds: [] })
  getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isDepartmentManager: false, classifications: [], restrictions: new Set() })
  h.uirCalls.length = 0
  h.uir = () => ({ data: [], count: 0, error: null })
  h.employee = { data: { id: GOOD, full_name: 'Guard One', guard_code: 'G-1' }, error: null }
  createClient.mockImplementation(async () => stubClient())
  h.nowMs = Date.parse('2026-11-13T12:00:00+08:00') // midday Manila; the last counted day is 11-12
  // An admin's scope is every store and detachment (all clients), read from these two tables.
  h.tables = { clients: [{ id: 'c1', name: 'McDonalds', uirs_required: true, uirs_required_since: null }], stores: [{ id: 'st-own' }, { id: 'st-all' }], detachments: [{ id: 'det-own' }, { id: 'det-all' }] }
  h.scope.scope.isCatchAll = false; h.scope.scope.excludedClientIds = []
  h.scope.ok = true; h.windows = []; h.windowsOk = true; h.dutyFails = false; h.windowReads = 0; h.rpcs.length = 0; h.scopeCalls.length = 0
  h.rpcVia.length = 0; h.serviceOther.length = 0; h.hasAdmin = true; h.serviceByDay = null; h.serviceRpcs.length = 0
  h.byDay = () => ({ data: [], error: null })
})
afterEach(cleanup)

describe('guard UIR history page — guard id from the URL', () => {
  // MUTATION: remove the `if (!UUID_RE.test(guardId)) notFound()` guard -> red
  it.each([['abc'], ["1' or 1=1"], ['3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b1'], ['']])(
    'malformed id %j ⇒ notFound is thrown and no client / query is ever created',
    async (bad) => {
      await expect(call(bad)).rejects.toMatchObject({ digest: expect.stringMatching(/404|NOT_FOUND/) })
      expect(createClient).not.toHaveBeenCalled()
      expect(requireSaOrAdminPage).not.toHaveBeenCalled()
    },
  )
  it('a section-view denial still wins first (the id check never runs ahead of the section gate)', async () => {
    requireSectionViewPage.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/x;307;' }))
    await expect(call('abc')).rejects.toMatchObject({ digest: expect.stringMatching(/NEXT_REDIRECT/) })
  })
  it('a valid uuid (any case) renders the page for that guard', async () => {
    render(await call(GOOD.toUpperCase()))
    expect(screen.getByRole('heading', { name: /Guard One/ })).toBeTruthy()
    expect(createClient).toHaveBeenCalledTimes(1)
  })
})

const day = (report_date: string, zero_guards: number, one_guards: number) => ({ report_date, duty_guards: 1, zero_guards, one_guards })
const ownCall = (a: Record<string, unknown>) => (a.p_detachment_ids as string[]).includes('det-own')

describe('guard UIR history page — missed-days calendar', () => {
  it('?section & ?month: by-day reads carry the guard and the section scope; an admin gets every store and detachment, the section\'s client as its own arg', async () => {
    render(await call(GOOD, { section: 'planet-sports', month: '2026-11' }))
    expect(h.scopeCalls[0][2]).toBe('Planet Sports')
    expect(h.scopeCalls[0][1]).toMatchObject({ isAdmin: true })
    expect(h.rpcs[0]).toEqual({
      p_store_ids: ['st-own', 'st-all'], p_detachment_ids: ['det-own', 'det-all'], p_from: '2026-11-01', p_to: '2026-11-12', p_guard_id: GOOD,
      p_client_id: 'c1', p_exclude_client_ids: null,
    })
    expect(screen.getByText('All Planet Sports sites, November 2026')).toBeTruthy()
  })
  it('a missing or unknown section means McDonald\'s (even a prototype key)', async () => {
    for (const section of [undefined, 'nope', 'constructor']) {
      h.scopeCalls.length = 0
      render(await call(GOOD, { section }))
      expect(h.scopeCalls[0][2]).toBe('McDonalds')
      cleanup()
    }
  })
  it('a missing or malformed month opens the month of the list\'s default window: on the 1st that is the month that just ended, not a blank one', async () => {
    h.nowMs = Date.parse('2026-11-01T09:00:00+08:00')
    render(await call(GOOD, { month: '2026-13' }))
    expect(screen.getByText('All McDonald\'s sites, October 2026')).toBeTruthy()
    expect(h.rpcs[0]).toMatchObject({ p_from: '2026-10-01', p_to: '2026-10-31' })
  })
  it('Review Focus 4: the previous month\'s last cell is blank at 07:59 Manila on the 1st and counted at 08:00, like the list', async () => {
    h.byDay = () => ({ data: [day('2026-10-31', 1, 0)], error: null })
    h.nowMs = Date.parse('2026-11-01T07:59:00+08:00')
    render(await call(GOOD, { month: '2026-10' }))
    expect(screen.queryByLabelText('31 Oct: no UIR')).toBeNull()
    cleanup()
    h.nowMs = Date.parse('2026-11-01T08:00:00+08:00')
    render(await call(GOOD, { month: '2026-10' }))
    expect(screen.getByLabelText('31 Oct: no UIR')).toBeTruthy()
  })
  describe('own over covered (the list\'s rule, ownership window = the month capped at the last counted day)', () => {
    const asSa = () => {
      requireSaOrAdminPage.mockResolvedValue({ isAdmin: false, roles: [], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'], userId: 'u1', storeIds: ['st-own'], detachmentIds: ['det-own'] })
      h.windows = [{ detachmentId: 'det-cov', from: '2026-09-01', until: '2026-12-31' }]
    }
    it('own miss Mon, covered miss Tue, compliant covered Wed: Monday counted; Tuesday covered, not counted, but opens the day page; Wednesday a check', async () => {
      asSa()
      h.byDay = (a) => ({ data: ownCall(a) ? [day('2026-11-02', 1, 0)] : [day('2026-11-03', 1, 0), day('2026-11-04', 0, 0)], error: null })
      render(await call(GOOD, { month: '2026-11' }))
      expect(screen.getByText("1 short days in November 2026: 1 with none, 0 with one")).toBeTruthy()
      expect(screen.getByRole('link', { name: /^2 Nov/ }).getAttribute('href')).toBe(`/dashboard/reports/securityassistant/uir/guards/${GOOD}/day/2026-11-02`)
      const covered = screen.getByRole('link', { name: /^3 Nov/ })
      expect(covered.getAttribute('href')).toBe(`/dashboard/reports/securityassistant/uir/guards/${GOOD}/day/2026-11-03`)
      expect(covered.getAttribute('title')).toBe('Covered site: view only')
      expect(screen.getByRole('link', { name: /^2 Nov/ }).getAttribute('title')).toBeNull()
      expect(screen.getByLabelText('4 Nov: 2+ UIRs (Covered site: view only)')).toBeTruthy()
    })
    it('cross-month: own miss 5 Oct + covered miss 20 Oct counts ONE in October; November with nothing own counts none', async () => {
      asSa()
      h.byDay = (a) => ({ data: a.p_from === '2026-10-01' ? (ownCall(a) ? [day('2026-10-05', 0, 1)] : [day('2026-10-20', 1, 0)]) : [], error: null })
      render(await call(GOOD, { month: '2026-10' }))
      expect(screen.getByText('1 short days in October 2026: 0 with none, 1 with one')).toBeTruthy()
      cleanup()
      render(await call(GOOD, { month: '2026-11' }))
      expect(screen.getByText('No short days in November 2026')).toBeTruthy()
    })
    it('a month with only covered misses counts them (no own miss in the month)', async () => {
      asSa()
      h.byDay = (a) => ({ data: ownCall(a) ? [] : [day('2026-11-03', 1, 0), day('2026-11-05', 0, 1)], error: null })
      render(await call(GOOD, { month: '2026-11' }))
      expect(screen.getByText('2 short days in November 2026: 1 with none, 1 with one')).toBeTruthy()
    })
  })
  describe('#405: a UIR filed at another SA\'s site counts toward the guard\'s day', () => {
    const sa = { isAdmin: false, roles: ['sa'], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'], userId: 'u1', storeIds: ['st-own'], detachmentIds: ['det-own'] }
    // On the SA's session, row security hid the other site's UIR from the count and the day read short.
    it("an SA's calendar shows a day complete when only the any-site read sees the second UIR; both reads carry the SA's own scope and this guard", async () => {
      requireSaOrAdminPage.mockResolvedValue(sa)
      h.byDay = () => ({ data: [day('2026-11-02', 0, 1)], error: null })
      h.serviceByDay = () => ({ data: [day('2026-11-02', 0, 0)], error: null })
      render(await call(GOOD, { month: '2026-11' }))
      expect(screen.getByText('No short days in November 2026')).toBeTruthy()
      expect(screen.getByLabelText('2 Nov: 2+ UIRs')).toBeTruthy()
      expect(h.rpcVia).toEqual(['service', 'session'])
      expect(h.rpcs[0]).toMatchObject({ p_store_ids: ['st-own'], p_detachment_ids: ['det-own'], p_guard_id: GOOD })
      expect(h.serviceRpcs).toEqual(h.rpcs)
      expect(h.serviceOther).toEqual([])
      expect(screen.getByText(/✓ 2\+ UIRs at any site/)).toBeTruthy()
    })
    // Falling back to the session count would show a false short day under a legend that says "at any site".
    it('with no service key an SA gets the failed state, not the session count', async () => {
      requireSaOrAdminPage.mockResolvedValue(sa)
      h.hasAdmin = false
      h.byDay = () => ({ data: [day('2026-11-02', 0, 1)], error: null })
      render(await call(GOOD, { month: '2026-11' }))
      expect(screen.getByRole('alert').textContent).toBe("Couldn't load this month's calendar. Try again.")
      expect(screen.queryByText(/short days/)).toBeNull()
    })
    it('an admin reads on the session client only', async () => {
      render(await call(GOOD, { month: '2026-11' }))
      expect(h.rpcVia).toEqual(['session'])
    })
  })
  describe("R3: the RPC admits rows by the viewer's whole scope and the section's client is a separate arg", () => {
    const asSaWithOtherClientSites = () => {
      requireSaOrAdminPage.mockResolvedValue({ isAdmin: false, roles: [], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'], userId: 'u1', storeIds: ['st-own', 'st-other-client'], detachmentIds: ['det-own', 'det-other-client'] })
    }
    // R3-F1: section-intersected arrays would drop the days of this client's guards at the viewer's detachment of ANOTHER client.
    it("R3-F1: a non-admin's own read passes the viewer's full stores and detachments (another client's included), not the section's slice", async () => {
      asSaWithOtherClientSites()
      render(await call(GOOD, { month: '2026-11' }))
      expect(h.rpcs[0]).toMatchObject({ p_store_ids: ['st-own', 'st-other-client'], p_detachment_ids: ['det-own', 'det-other-client'] })
    })
    it("an admin's read passes every store and detachment, whatever the client", async () => {
      render(await call(GOOD, { month: '2026-11' }))
      expect(h.rpcs[0]).toMatchObject({ p_store_ids: ['st-own', 'st-all'], p_detachment_ids: ['det-own', 'det-all'] })
    })
    // Without the client arg the RPC has no client filter: another client's rows would land in this section's calendar.
    it('R3-B2: a single-client section passes its client id and no exclusion list', async () => {
      render(await call(GOOD, { month: '2026-11' }))
      expect(h.rpcs[0]).toMatchObject({ p_client_id: 'c1', p_exclude_client_ids: null })
    })
    it('R3-B2: the catch-all passes the sectioned clients as the exclusion list and no client id', async () => {
      h.scope.scope.isCatchAll = true; h.scope.scope.excludedClientIds = ['c-mcdo', 'c-ps']
      h.tables.clients = [{ id: 'c9', name: 'Other', uirs_required: true, uirs_required_since: null }]
      render(await call(GOOD, { section: 'other', month: '2026-11' }))
      expect(h.rpcs[0]).toMatchObject({ p_client_id: null, p_exclude_client_ids: ['c-mcdo', 'c-ps'] })
    })
    it('R3-B1: a detachment of another client the viewer covers reaches the covered read', async () => {
      asSaWithOtherClientSites()
      h.windows = [{ detachmentId: 'det-elsewhere', from: '2026-09-01', until: '2026-12-31' }]
      render(await call(GOOD, { month: '2026-11' }))
      expect(h.rpcs.map((a) => [a.p_store_ids, a.p_detachment_ids])).toEqual([
        [['st-own', 'st-other-client'], ['det-own', 'det-other-client']],
        [[], ['det-elsewhere']],
      ])
    })
  })
  it('a failed read shows the calendar failure text and never the summary or "No short days"', async () => {
    h.byDay = () => ({ data: null, error: { message: 'boom' } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await call(GOOD, { month: '2026-11' }))
    expect(screen.getByRole('alert').textContent).toBe("Couldn't load this month's calendar. Try again.")
    expect(screen.queryByText(/short days/)).toBeNull()
    spy.mockRestore()
  })
  it('a section with no required client shows the section note; an SA with no sites of a required section gets the empty-scope note instead', async () => {
    h.tables = { clients: [] }
    render(await call(GOOD, { month: '2026-11' }))
    expect(screen.getByText("UIRs aren't required for McDonald's.")).toBeTruthy()
    expect(h.rpcs).toHaveLength(0)
    cleanup()
    h.tables = { clients: [{ id: 'c1', name: 'McDonalds', uirs_required: true, uirs_required_since: null }] }
    h.scope.scope = { ...h.scope.scope, storeIds: [], detachmentIds: [] }
    requireSaOrAdminPage.mockResolvedValue({ isAdmin: false, roles: [], headClientIds: [], ownStoreIds: [], ownDetachmentIds: [], userId: 'u1', storeIds: [], detachmentIds: [] })
    render(await call(GOOD, { month: '2026-11' }))
    expect(screen.getByText("No McDonald's sites in your scope.")).toBeTruthy()
    expect(screen.queryByText(/aren't required/)).toBeNull()
    h.scope.scope = { ...h.scope.scope, storeIds: ['st-own'], detachmentIds: ['det-own'] }
  })
  it('links the three sections, keeping the month', async () => {
    render(await call(GOOD, { section: 'other', month: '2026-11' }))
    const nav = screen.getByRole('navigation', { name: 'Section' })
    expect(Array.from(nav.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ["McDonald's", '?section=mcdonalds&month=2026-11'], ['Planet Sports', '?section=planet-sports&month=2026-11'], ['Other Clients', '?section=other&month=2026-11'],
    ])
  })
})

// --- the UIR table: paging, counts, filters, failures, the name link -------------------------------------------------------
const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, uir_ref: `UIR-${n}`, incident_date: '2026-11-02T04:00:00+00:00',
  created_at: '2026-11-02T05:00:00+00:00', filed_at: '2026-11-02T05:00:00+00:00', review_status: 'approved', risk_category: 'low',
  incident_type: 'Trespassing', store_id: null, stores: null, detachment_id: null, detachments: { name: 'Det Alpha' }, ...over,
})
/** Head-count answers by bucket, read off the recorded filter ops. */
const headCounts = (c: UirCall, by: { all?: number; approved?: number; pending?: number; revision?: number }) => {
  const eq = c.ops.find((o) => o[0] === 'eq' && o[1] === 'review_status')
  const rev = c.ops.find((o) => o[0] === 'in' && o[1] === 'review_status')
  return { count: rev ? by.revision ?? 0 : eq ? (eq[2] === 'approved' ? by.approved ?? 0 : by.pending ?? 0) : by.all ?? 0, error: null }
}
const listCall = () => h.uirCalls.find((c) => c.kind === 'list')
const cardValue = (label: string) => screen.getByText(label).nextElementSibling?.textContent

describe('guard UIR history page — the guard name', () => {
  const profile = `/dashboard/admin/human-resources/employees/${GOOD}`
  // A link the viewer cannot open just bounces them to /dashboard.
  it('an admin who can view human-resources gets the name as a link to the HR profile', async () => {
    render(await call(GOOD))
    expect(screen.getByRole('link', { name: 'Guard One' }).getAttribute('href')).toBe(profile)
  })
  it('DENY: an admin whose classification cannot view human-resources, and an SA, see the name as plain text', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, isDepartmentManager: false, classifications: [], restrictions: new Set() })
    render(await call(GOOD))
    expect(screen.queryByRole('link', { name: 'Guard One' })).toBeNull()
    expect(screen.getByRole('heading', { name: /Guard One/ })).toBeTruthy()
    cleanup()
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, isDepartmentManager: false, classifications: [], restrictions: new Set() })
    requireSaOrAdminPage.mockResolvedValue({ isAdmin: false, roles: [], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: [], userId: 'u1', storeIds: ['st-own'], detachmentIds: [] })
    render(await call(GOOD))
    expect(screen.queryByRole('link', { name: 'Guard One' })).toBeNull()
  })
  // MUTATION: drop `if (!guardData) notFound()` -> a bad or invisible guard id renders "Unknown Guard" with an empty table
  it('a guard row that is not there is a 404, and a failed guard read is a retry alert, not "Unknown Guard"', async () => {
    h.employee = { data: null as never, error: null }
    await expect(call(GOOD)).rejects.toMatchObject({ digest: expect.stringMatching(/404|NOT_FOUND/) })
    h.employee = { data: null as never, error: { code: 'XX000', message: 'boom' } }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await call(GOOD))
    expect(screen.getByRole('alert').textContent).toBe("Couldn't load this guard. Try again.")
    expect(screen.queryByText('Unknown Guard')).toBeNull()
  })
})

describe('guard UIR history page — the UIR table', () => {
  // MUTATION: put `.limit(200)` back / drop `.range` -> page 2 shows the first rows again, or the oldest UIRs never show
  it('page 2 reads range 25-49, newest first with the id tiebreak, and numbers its rows from 26', async () => {
    h.uir = (c) => (c.kind === 'head' ? { count: 60, error: null } : c.kind === 'list' ? { data: [row(26), row(27)], error: null } : { data: [], error: null })
    render(await call(GOOD, { page: '2' }))
    const list = listCall()!
    expect(list.ops.filter((o) => o[0] === 'order')).toEqual([['order', 'incident_date', { ascending: false }], ['order', 'id', { ascending: false }]])
    expect(list.ops.find((o) => o[0] === 'range')).toEqual(['range', 25, 49])
    expect(screen.getAllByRole('row').slice(1).map((r) => r.querySelector('td')?.textContent)).toEqual(['26', '27'])
    expect(screen.getByText('26–50 of 60')).toBeTruthy()
    expect(screen.getByRole('link', { name: '‹ Prev' }).getAttribute('href')).toBe('?section=mcdonalds&month=2026-11#uirs')
  })
  // A page past the end must not ask for rows that are not there (PostgREST answers 416) or show an empty table.
  it('a page past the end is clamped to the last page', async () => {
    h.uir = (c) => (c.kind === 'head' ? { count: 60, error: null } : { data: [row(51)], error: null })
    render(await call(GOOD, { page: '99' }))
    expect(listCall()!.ops.find((o) => o[0] === 'range')).toEqual(['range', 50, 74])
    expect(screen.getByText('Page 3 of 3')).toBeTruthy()
  })
  // MUTATION: show "No UIRs found" for an errored list -> a database blip tells the SA the guard filed nothing
  it('a failed list read shows the retry alert and never "No UIRs found"', async () => {
    h.uir = (c) => (c.kind === 'list' ? { data: null, error: { code: '57014' } } : { data: [], count: 5, error: null })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await call(GOOD))
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain("Couldn't load this guard's UIRs. Try again.")
    expect(screen.queryByText(/No UIRs found/)).toBeNull()
    expect(spy).toHaveBeenCalledWith('[uir-history] list read failed', { guardId: GOOD, code: '57014' })
  })
  it('a failed count shows a dash on its card, and a failed count of the chosen bucket is the retry alert, not an empty table', async () => {
    h.uir = (c) => (c.kind === 'head' ? { count: null, error: { code: '57014' } } : { data: [], error: null })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await call(GOOD))
    expect(cardValue('Approved')).toBe('—')
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain("Couldn't load this guard's UIRs. Try again.")
  })
  // MUTATION: count the rows on screen (the old uirs.filter(...)) -> every card caps at the page size, or at 200
  it('the cards count every UIR in scope with head-only counts, not the rows on the page; "Filed late" counts only the chip of that name', async () => {
    const lean = [
      { ...row(1), filed_at: '2026-11-06T04:00:00+00:00', created_at: '2026-11-06T04:00:00+00:00' }, // filed 4 days after: late
      { ...row(2), filed_at: '2026-11-02T05:00:00+00:00', created_at: '2026-11-06T04:00:00+00:00' }, // phone says on time, server got it late: "Synced late"
      row(3), // on time
    ]
    h.uir = (c) => (c.kind === 'head' ? headCounts(c, { all: 130, approved: 90, pending: 30, revision: 10 }) : c.kind === 'lean' ? { data: lean, error: null } : { data: [row(1)], error: null })
    render(await call(GOOD))
    expect([cardValue('Total UIRs'), cardValue('Approved'), cardValue('Pending'), cardValue('For Revision / Rejected'), cardValue('Filed late')]).toEqual(['130', '90', '30', '10', '1'])
    const heads = h.uirCalls.filter((c) => c.kind === 'head')
    expect(heads).toHaveLength(4)
    expect(heads.every((c) => c.select === 'id')).toBe(true)
  })
  it('DENY: every read of a non-admin carries the SA scope filter; an admin\'s carries none', async () => {
    const sa = { isAdmin: false, roles: [], headClientIds: ['c-head'], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'], userId: 'u1', storeIds: ['st-own'], detachmentIds: ['det-own'] }
    h.uir = (c) => (c.kind === 'head' ? { count: 3, error: null } : { data: [row(1)], error: null })
    render(await call(GOOD))
    expect(h.uirCalls.length).toBeGreaterThan(0)
    expect(h.uirCalls.every((c) => !c.ops.some((o) => o[0] === 'or'))).toBe(true)
    cleanup(); h.uirCalls.length = 0
    requireSaOrAdminPage.mockResolvedValue(sa)
    render(await call(GOOD))
    const scope = buildSaScopeOr(sa)
    expect(h.uirCalls.map((c) => c.kind).sort()).toEqual(['head', 'head', 'head', 'head', 'lean', 'list'])
    for (const c of h.uirCalls) expect(c.ops.filter((o) => o[0] === 'or')).toEqual([['or', scope]])
  })
  // MUTATION: ignore ?status / ?uirMonth / ?det -> the cards, the table and the CSV disagree with the chosen filter
  it('?status, ?uirMonth and ?det reach the list and the counts; a malformed det is ignored', async () => {
    const det = '9a1b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b99'
    h.uir = (c) => (c.kind === 'head' ? headCounts(c, { revision: 4 }) : { data: [row(1, { review_status: 'rejected' })], error: null })
    render(await call(GOOD, { status: 'revision', uirMonth: '2026-11', det }))
    const list = listCall()!
    expect(list.ops).toContainEqual(['in', 'review_status', ['for_revision', 'rejected']])
    expect(list.ops).toContainEqual(['gte', 'incident_date', '2026-10-31T16:00:00.000Z'])
    expect(list.ops).toContainEqual(['lt', 'incident_date', '2026-11-30T16:00:00.000Z'])
    expect(list.ops).toContainEqual(['eq', 'detachment_id', det])
    // the month and detachment narrow every count too (the bucket's own filter differs per card)
    for (const c of h.uirCalls.filter((x) => x.kind === 'head')) expect(c.ops).toContainEqual(['eq', 'detachment_id', det])
    expect(screen.getByRole('link', { name: /For Revision/ }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: /Approved/ }).getAttribute('href')).toBe(`?section=mcdonalds&month=2026-11&status=approved&uirMonth=2026-11&det=${det}#uirs`)
    cleanup(); h.uirCalls.length = 0
    h.uir = (c) => (c.kind === 'head' ? { count: 3, error: null } : { data: [row(1)], error: null })
    render(await call(GOOD, { status: 'nope', uirMonth: '2026-13', det: "x' or 1=1" }))
    expect(listCall()!.ops.some((o) => ['gte', 'lt'].includes(String(o[0])) || o[1] === 'detachment_id' || o[1] === 'review_status')).toBe(false)
  })
  // MUTATION: drop the form's key -> after Clear filters / Show month (soft navigations) the selects keep their old value and the next Apply restores a cleared filter
  it('R1-B1: the filter selects follow the URL on a soft navigation (same mounted form, new filters)', async () => {
    const det = '9a1b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b99'
    h.uir = (c) => (c.kind === 'head' ? { count: 1, error: null } : { data: [row(1, { detachment_id: det })], error: null })
    const { rerender } = render(await call(GOOD, { uirMonth: '2026-11', det }))
    const selects = () => [screen.getByLabelText('Month'), screen.getByLabelText('Detachment')] as HTMLSelectElement[]
    expect(selects().map((s) => s.value)).toEqual(['2026-11', det])
    rerender(await call(GOOD, {}))
    expect(selects().map((s) => s.value)).toEqual(['', ''])
  })
  // MUTATION: build detOptions from the lean read only -> a failed lean read shows "All detachments" while the list is still filtered, and Apply drops the filter
  it('R1-B3: the active detachment stays selected when the lean read failed', async () => {
    const det = '9a1b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b99'
    h.uir = (c) => (c.kind === 'head' ? { count: 1, error: null } : c.kind === 'lean' ? { data: null, error: { code: '57014' } } : { data: [row(1)], error: null })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await call(GOOD, { det }))
    expect((screen.getByLabelText('Detachment') as HTMLSelectElement).value).toBe(det)
  })
  it('?status=late pages the late rows by their ids; the incident type column shows; the calendar links the month into the table', async () => {
    const late = (n: number) => ({ ...row(n), filed_at: '2026-11-09T04:00:00+00:00', created_at: '2026-11-09T04:00:00+00:00' })
    h.uir = (c) => (c.kind === 'lean' ? { data: [late(1), row(2), late(3)], error: null } : c.kind === 'list' ? { data: [late(1), late(3)], error: null } : { count: 9, error: null })
    render(await call(GOOD, { status: 'late', month: '2026-11' }))
    const inOp = listCall()!.ops.find((o) => o[0] === 'in')!
    expect([...(inOp[2] as string[])].sort()).toEqual([late(1).id, late(3).id])
    expect(screen.getByRole('columnheader', { name: 'Incident Type' })).toBeTruthy()
    expect(screen.getAllByText('Trespassing')).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'Show November 2026 UIRs in the table' }).getAttribute('href')).toBe('?section=mcdonalds&month=2026-11&status=late&uirMonth=2026-11#uirs')
  })
})

describe('guard UIR history page — sites the viewer covers', () => {
  const sa = { isAdmin: false, roles: [], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'], userId: 'u1', storeIds: ['st-own'], detachmentIds: ['det-own'] }
  const NOTICE = "Couldn't check the sites you cover, so their UIRs may be missing from the totals and the table. Reload to try again."
  const cover = (detachmentId: string) => ({ detachmentId, from: '2026-09-01', until: '2026-12-31' })
  /** `dets`: where the guard has UIRs the session can see (the read that narrows the covered ids). */
  const answers = (dets: string[]) => (c: UirCall) =>
    c.kind === 'head' ? { count: 3, error: null }
    : c.kind === 'sites' ? { data: dets.map((d, i) => ({ id: row(i + 1).id, detachment_id: d })), error: null }
    : { data: [row(1)], error: null }
  const tableReads = () => h.uirCalls.filter((c) => c.kind !== 'sites')
  const expectFilterOnAllReads = (filter: string) => {
    expect(tableReads().map((c) => c.kind).sort()).toEqual(['head', 'head', 'head', 'head', 'lean', 'list'])
    for (const c of tableReads()) expect(c.ops.filter((o) => o[0] === 'or')).toEqual([['or', filter]])
  }

  // MUTATION: scope the table with buildSaScopeOr alone -> the calendar shows a covered site's UIRs that the table and counts omit
  it('ALLOW: a covered site the guard has a UIR at is in the filter of every count and list read', async () => {
    requireSaOrAdminPage.mockResolvedValue(sa)
    h.windows = [cover('det-cov')]
    h.uir = answers(['det-own', 'det-cov'])
    render(await call(GOOD))
    expectFilterOnAllReads(scopeOrWithCovered(buildSaScopeOr(sa), ['det-cov']))
    const sites = h.uirCalls.find((c) => c.kind === 'sites')!
    expect(sites.ops).toContainEqual(['eq', 'guard_id', GOOD])
    expect(sites.ops).toContainEqual(['is', 'deleted_at', null])
    expect(screen.queryByText(NOTICE)).toBeNull()
  })
  // MUTATION: put every covered id in the filter -> an all-time cover of many sites builds a URL too long to send (h12);
  // put every site of the guard in it -> the filter asks about sites the SA neither holds nor covers
  it('DENY: a covered site without a UIR of this guard, and a site the SA neither holds nor covers, stay out of the filter', async () => {
    requireSaOrAdminPage.mockResolvedValue(sa)
    h.windows = [cover('det-cov'), cover('det-cov-empty')]
    h.uir = answers(['det-own', 'det-cov', 'det-stranger'])
    render(await call(GOOD))
    expectFilterOnAllReads(scopeOrWithCovered(buildSaScopeOr(sa), ['det-cov']))
  })
  // MUTATION: resolve coverage for admins too -> a scope filter or an extra read narrows / slows the admin's unfiltered view
  it('DENY: an admin triggers no coverage read and no site read, and no read carries a filter', async () => {
    h.windows = [cover('det-cov')]
    h.uir = answers(['det-cov'])
    render(await call(GOOD))
    expect(h.windowReads).toBe(0)
    expect(h.uirCalls.some((c) => c.kind === 'sites' || c.ops.some((o) => o[0] === 'or'))).toBe(false)
  })
  // MUTATION: swallow either failed read -> the covered site's UIRs vanish and the page reads as complete; put the notice below the
  // cards -> their partial totals read as complete
  it.each(['coverage windows', 'guard sites'])('a failed %s read keeps the own scope and says covered sites may be missing', async (which) => {
    requireSaOrAdminPage.mockResolvedValue(sa)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.windows = [cover('det-cov')]
    h.windowsOk = which !== 'coverage windows'
    const ok = answers(['det-cov'])
    h.uir = (c) => (c.kind === 'sites' && which === 'guard sites' ? { data: null, error: { code: '57014' } } : ok(c))
    render(await call(GOOD))
    expectFilterOnAllReads(buildSaScopeOr(sa))
    const notice = screen.getByText(NOTICE)
    expect(notice.getAttribute('role')).toBe('status')
    expect(notice.compareDocumentPosition(screen.getByRole('navigation', { name: 'UIR status' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('guard UIR history page — the month filter counts by duty day', () => {
  const sa = { isAdmin: false, roles: [], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'], userId: 'u1', storeIds: ['st-own'], detachmentIds: ['det-own'] }
  const NOTICE = "Couldn't check night-shift dates, so the month follows the incident date: a night-shift UIR written after midnight may be listed under the next month. Reload to try again."
  // 01:00 on 1 Dec in Manila, written after the night shift of 30 Nov.
  const night = row(7, { incident_date: '2026-11-30T17:00:00+00:00', filed_at: '2026-12-05T04:00:00+00:00', created_at: '2026-12-05T04:00:00+00:00' })
  const NOV = 'incident_date.gte.2026-10-31T16:00:00.000Z,incident_date.lt.2026-11-30T16:00:00.000Z'
  const DEC = 'incident_date.gte.2026-11-30T16:00:00.000Z,incident_date.lt.2026-12-31T16:00:00.000Z'
  const withNightRow = () => {
    h.tables.v_uir_duty_day = [{ uir_id: night.id, duty_date: '2026-11-30', incident_date: night.incident_date }]
    h.uir = (c) => (c.kind === 'head' ? { count: 1, error: null } : { data: [night], error: null })
  }
  const filteredReads = () => h.uirCalls.filter((c) => c.kind === 'head' || c.kind === 'list')

  // Failure: the calendar shows 30 Nov as covered while November's table and counts leave those UIRs out and December's hold them
  it.each([
    ['2026-11', `and(${NOV}),id.in.(${night.id})`],
    ['2026-12', `and(${DEC},id.not.in.(${night.id}))`],
  ])('%s: a night-shift UIR of 30 Nov written on 1 Dec is filtered by its duty month, on top of the SA scope', async (uirMonth, filter) => {
    requireSaOrAdminPage.mockResolvedValue(sa)
    withNightRow()
    render(await call(GOOD, { uirMonth }))
    expect(filteredReads()).toHaveLength(5)
    for (const c of filteredReads()) {
      expect(c.ops.filter((o) => o[0] === 'or')).toEqual([['or', buildSaScopeOr(sa)], ['or', filter]])
      expect(c.ops.some((o) => o[0] === 'gte' || o[0] === 'lt')).toBe(false)
    }
    expect(screen.getByText(DUTY_DAY_RULE_TEXT)).toBeTruthy()
  })
  // Failure: "Filed late" and the month picker disagree with the table about which month the UIR is in
  it('the "Filed late" count and the month picker put the same UIR in November', async () => {
    withNightRow()
    // The row carries a "Filed late" chip too, so the card is found by its link.
    const lateCard = () => screen.getByRole('link', { name: /^Filed late/ }).querySelector('p:last-child')?.textContent
    render(await call(GOOD, { uirMonth: '2026-11' }))
    expect(lateCard()).toBe('1')
    const options = () => Array.from((screen.getByLabelText('Month') as HTMLSelectElement).options).map((o) => o.value)
    expect(options()).toEqual(['', '2026-11'])
    cleanup()
    render(await call(GOOD, { uirMonth: '2026-12' }))
    expect(lateCard()).toBe('0')
    expect(options()).toEqual(['', '2026-12', '2026-11'])
  })
  // Failure: a duty-day read error empties the page, or the incident-month list reads as if it were the duty month
  it('a failed duty-day read lists by incident month and says so, only while a month is filtered', async () => {
    withNightRow()
    h.dutyFails = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await call(GOOD, { uirMonth: '2026-12' }))
    const list = listCall()!
    expect(list.ops).toContainEqual(['gte', 'incident_date', '2026-11-30T16:00:00.000Z'])
    expect(list.ops.some((o) => o[0] === 'or')).toBe(false)
    expect(screen.getByText(NOTICE).getAttribute('role')).toBe('status')
    expect(screen.queryByText(DUTY_DAY_RULE_TEXT)).toBeNull()
    expect(spy).toHaveBeenCalledWith('[uir-history] duty-day read failed', { guardId: GOOD, error: expect.any(Error) })
    cleanup()
    render(await call(GOOD))
    expect(screen.queryByText(NOTICE)).toBeNull()
  })
})
