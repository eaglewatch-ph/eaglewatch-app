import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const createClient = vi.hoisted(() => vi.fn())
const requireSaOrAdminPage = vi.hoisted(() => vi.fn())
const requireSectionViewPage = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage }))
vi.mock('@/components/nav/BackLink', () => ({ BackLink: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/reports/ReportStatusBadge', () => ({ default: () => null }))
vi.mock('../GuardCoachingSection', () => ({ GuardCoachingSection: () => null }))
// Calendar plumbing: the section scope, coverage windows, request clock and the by-day RPC are all controlled here.
const h = vi.hoisted(() => ({
  nowMs: 0,
  tables: {} as Record<string, unknown[]>,
  scope: { ok: true as boolean, scope: { clientId: 'c1', isCatchAll: false, excludedClientIds: [] as string[], storeIds: ['st-own'], detachmentIds: ['det-own'], clientStoreIdsAll: ['st-own', 'st-all'], clientDetachmentIdsAll: ['det-own', 'det-cov', 'det-all'] } },
  windows: [] as Array<{ detachmentId: string; from: string; until: string }>,
  byDay: (_a: Record<string, unknown>): { data: unknown[] | null; error: unknown } => ({ data: [], error: null }),
  rpcs: [] as Array<Record<string, unknown>>,
  scopeCalls: [] as unknown[][],
}))
vi.mock('@/lib/uir/scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/uir/scope')>()),
  resolveClientUirScopeChecked: async (...a: unknown[]) => { h.scopeCalls.push(a); return h.scope },
}))
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: async () => ({ ok: true, windows: h.windows }) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => h.nowMs,
  getRequestTodayPHT: () => new Date(h.nowMs + 8 * 3600_000).toISOString().slice(0, 10),
}))

import GuardUirHistoryPage from '../page'

const GOOD = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
function stubClient() {
  const builder = (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'order', 'limit', 'or']) b[m] = () => b
    b.range = () => Promise.resolve({ data: h.tables[table] ?? [], error: null, status: 200 })
    b.maybeSingle = () => Promise.resolve({ data: { id: GOOD, full_name: 'Guard One', guard_code: 'G-1' } })
    b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: h.tables[table] ?? [] }).then(res)
    return b
  }
  return {
    from: (t: string) => builder(t),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === 'uir_shortfall_by_day') h.rpcs.push(args)
      return Promise.resolve(h.byDay(args))
    },
  }
}
const call = (guardId: string, sp: Record<string, string | undefined> = {}) =>
  GuardUirHistoryPage({ params: Promise.resolve({ guardId }), searchParams: Promise.resolve(sp) })

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionViewPage.mockResolvedValue(undefined)
  requireSaOrAdminPage.mockResolvedValue({ isAdmin: true, roles: [] })
  createClient.mockImplementation(async () => stubClient())
  h.nowMs = Date.parse('2026-11-13T12:00:00+08:00') // midday Manila; the last counted day is 11-12
  // An admin's scope is every store and detachment (all clients), read from these two tables.
  h.tables = { clients: [{ id: 'c1', name: 'McDonalds', uirs_required: true, uirs_required_since: null }], stores: [{ id: 'st-own' }, { id: 'st-all' }], detachments: [{ id: 'det-own' }, { id: 'det-all' }] }
  h.scope.scope.isCatchAll = false; h.scope.scope.excludedClientIds = []
  h.scope.ok = true; h.windows = []; h.rpcs.length = 0; h.scopeCalls.length = 0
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
