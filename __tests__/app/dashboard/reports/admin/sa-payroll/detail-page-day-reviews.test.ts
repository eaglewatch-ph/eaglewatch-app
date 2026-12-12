// The DMC detail page: day links, the viewer's own tick states, the counter and the Approve lock - all from the strict ledger the approval re-check loaded.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(), ...o,
})
let access: Access
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

let dmcSaId: string
let reviewStatus: string
function query(overrides: Record<string, unknown> = {}): any {
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') return (res: (v: unknown) => void) => res({ data: [], error: null })
      if (p in overrides) return overrides[p]
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => query({
      single: async () => ({
        data: {
          id: 'dmc-1', sa_id: dmcSaId, payroll_period_id: 'p1', review_status: reviewStatus, reviewer_notes: null,
          reviewed_at: null, submitted_at: '2026-05-16T00:00:00Z', employees: { full_name: 'SA' },
          payroll_periods: { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-03' },
        },
      }),
    }),
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/sa-payroll/grid-builder', () => ({
  buildSAPayrollGrid: vi.fn(async () => ({ ledger: { totals: {}, coverUps: [], dayOffs: [] }, dailyLedger: {} })),
}))
vi.mock('@/lib/sa-payroll/coverup-reviews', () => ({ getCoverupReviews: vi.fn(async () => new Map()) }))

import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
const EMPTY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary

let collects: boolean
let verdictKind: 'match' | 'legacy' | 'unavailable' | 'changed'
vi.mock('@/lib/sa-payroll/approval-check', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/approval-check')>()),
  verifyBeforeApprove: vi.fn(async (_admin: unknown, ids: string[], collect?: Map<string, unknown>) => {
    if (collects) collect?.set(ids[0], { saId: 'emp-2', periodStart: '2026-05-01', periodEnd: '2026-05-03', summary: EMPTY, fingerprint: 'fp' })
    return new Map([[ids[0], verdictKind === 'changed' ? { kind: 'changed', storedHours: 1, currentHours: 2 } : { kind: verdictKind }]])
  }),
}))
const loadVisits = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: loadVisits }))
const loadReviews = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({ loadDayReviewsForDmc: loadReviews }))

import DetailPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/page'

function find(node: any, pred: (p: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? find(node.props.children, pred) : null
}
function findAll(node: any, pred: (p: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out }
  if (node.props) { if (pred(node.props)) out.push(node); findAll(node.props.children, pred, out) }
  return out
}
async function page() {
  const tree = await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })
  return {
    panel: find(tree, (p) => 'daysToReview' in p)?.props,
    grid: find(tree, (p) => 'dayReviewStates' in p)?.props,
    summary: find(tree, (p) => 'expectedSourceFingerprint' in p && 'reviewed' in p)?.props,
    // the per-day blocks rendered inside Mark-all's disclosure: wrapper (data-day) + its DaySections props
    dayBlocks: findAll(tree, (p) => 'data-day' in p).map((n) => ({ date: n.props['data-day'] as string, href: find(n.props.children, (p) => typeof p.href === 'string')?.props.href as string, sections: find(n.props.children, (p) => 'slice' in p && 'pay' in p && 'visits' in p)?.props })),
    allSections: findAll(tree, (p) => 'slice' in p && 'pay' in p && 'visits' in p),
  }
}
const mine = (workDate: string, over: Record<string, unknown> = {}) => ({
  dmcId: 'dmc-1', workDate, reviewedBy: 'user-1', reviewedAt: '2026-05-16T06:00:00.000Z',
  dayFingerprint: fingerprintDay(EMPTY, [], workDate), dayFingerprintVersion: DAY_FINGERPRINT_VERSION, ...over,
})
const DAYS = ['2026-05-01', '2026-05-02', '2026-05-03']

describe('detail page day reviews', () => {
  beforeEach(() => {
    dmcSaId = 'emp-2'; reviewStatus = 'pending'; own = { ok: true, ids: new Set(['emp-1']) }; access = mk({}); collects = true; verdictKind = 'match'
    loadVisits.mockReset(); loadReviews.mockReset()
    loadVisits.mockResolvedValue({ ok: true, byDay: new Map() })
    loadReviews.mockResolvedValue([])
  })

  it('(a) nothing ticked: all days to review, states none, the ledger fingerprint goes to the summary', async () => {
    const { panel, grid, summary } = await page()
    expect(panel.daysToReview).toEqual({ remaining: 3 })
    expect(grid.dayReviewStates).toEqual({ '2026-05-01': 'none', '2026-05-02': 'none', '2026-05-03': 'none' })
    expect(grid.dayHrefBase).toBe('/dashboard/reports/admin/sa-payroll/dmc-1/day')
    expect(summary).toMatchObject({ reviewed: 0, total: 3, expectedSourceFingerprint: 'fp', canTick: true })
  })
  it('(b) all three ticked and current: nothing remaining', async () => {
    loadReviews.mockResolvedValue(DAYS.map((d) => mine(d)))
    const { panel, summary } = await page()
    expect(panel.daysToReview).toEqual({ remaining: 0 })
    expect(summary).toMatchObject({ reviewed: 3, total: 3 })
  })
  it('(c) one stale and one missing: two remain', async () => {
    loadReviews.mockResolvedValue([mine('2026-05-01'), mine('2026-05-02', { dayFingerprint: 'old' })])
    const { panel, grid } = await page()
    expect(panel.daysToReview).toEqual({ remaining: 2 })
    expect(grid.dayReviewStates).toEqual({ '2026-05-01': 'current', '2026-05-02': 'stale', '2026-05-03': 'none' })
  })
  it("(d) another admin's ticks never count", async () => {
    loadReviews.mockResolvedValue(DAYS.map((d) => mine(d, { reviewedBy: 'user-2' })))
    expect((await page()).panel.daysToReview).toEqual({ remaining: 3 })
  })
  it('(e) day visits unreadable: Approve locked as unavailable, no review row (fail closed)', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    const { panel, grid, summary } = await page()
    expect(panel.daysToReview).toEqual({ unavailable: true })
    expect(grid.dayReviewStates).toBeNull()
    expect(summary).toBeUndefined()
  })
  it('(e2) day reviews unreadable (throws): unavailable too', async () => {
    loadReviews.mockRejectedValue(new Error('boom'))
    expect((await page()).panel.daysToReview).toEqual({ unavailable: true })
  })
  it('(f) the re-check could not run (no ledger collected, verdict unavailable): the "couldn\'t be checked" lock', async () => {
    collects = false; verdictKind = 'unavailable'
    const { panel, grid } = await page()
    expect(panel.daysToReview).toEqual({ unavailable: true })
    expect(grid.dayReviewStates).toBeNull()
  })
  it('R1-F2: a LEGACY-fingerprint DMC (older version, no ledger collected) gets NO "couldn\'t be checked" lock - reloading cannot help, only the send-back message shows', async () => {
    collects = false; verdictKind = 'legacy'
    const { panel, grid, summary } = await page()
    expect(panel.daysToReview).toBeNull()
    expect(grid.dayReviewStates).toBeNull()
    expect(summary).toBeUndefined()
  })
  it('R1-B1: Mark-all gets exactly the not-current days with the day fingerprint this render computed for each', async () => {
    loadReviews.mockResolvedValue([mine('2026-05-01'), mine('2026-05-02', { dayFingerprint: 'old' })])
    const { summary } = await page()
    expect(summary.remainingDays).toEqual({ '2026-05-02': fingerprintDay(EMPTY, [], '2026-05-02'), '2026-05-03': fingerprintDay(EMPTY, [], '2026-05-03') })
  })
  it('R2-F1: one DaySections block per REMAINING day (stale + none), none for a current day, each with a link to its day page', async () => {
    const v = { source: 'sp_mcdo', id: 'v1', workDate: '2026-05-02', storeId: 's', storeName: 'Store', guardName: null, arrivedAt: null, departedAt: null, travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: 'F', label: null }
    loadVisits.mockResolvedValue({ ok: true, byDay: new Map([['2026-05-02', [v]]]) })
    loadReviews.mockResolvedValue([mine('2026-05-01'), mine('2026-05-02', { dayFingerprint: 'old' })])
    const { dayBlocks, summary } = await page()
    expect(dayBlocks.map((b) => b.date)).toEqual(['2026-05-02', '2026-05-03'])
    expect(Object.keys(summary.remainingDays)).toEqual(['2026-05-02', '2026-05-03'])
    expect(dayBlocks.map((b) => b.href)).toEqual(['/dashboard/reports/admin/sa-payroll/dmc-1/day/2026-05-02', '/dashboard/reports/admin/sa-payroll/dmc-1/day/2026-05-03'])
    expect(dayBlocks[0].sections.visits).toEqual([v])
    expect(dayBlocks[1].sections.visits).toEqual([])
  })
  it('R2-F1: the fingerprint sent for day d is fingerprintDay of the SAME summary and visits handed to that day\'s DaySections (what the admin is shown is what is certified)', async () => {
    const v = { source: 'sp_mcdo', id: 'v1', workDate: '2026-05-02', storeId: 's', storeName: 'Store', guardName: null, arrivedAt: null, departedAt: null, travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: 'F', label: null }
    loadVisits.mockResolvedValue({ ok: true, byDay: new Map([['2026-05-02', [v]]]) })
    const { dayBlocks, summary } = await page()
    expect(dayBlocks).toHaveLength(3)
    for (const b of dayBlocks) expect(summary.remainingDays[b.date]).toBe(fingerprintDay(EMPTY, b.sections.visits, b.date))
    expect(summary.remainingDays['2026-05-02']).not.toBe(fingerprintDay(EMPTY, [], '2026-05-02'))
  })
  it('R3-F1: under each day\'s h2 the inner DaySections headings are h3 (no run of sibling h2s)', async () => {
    const tree = await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })
    const blocks = findAll(tree, (p) => 'data-day' in p)
    expect(blocks).toHaveLength(3)
    for (const b of blocks) {
      expect(findAll(b.props.children, () => true).filter((n) => n.type === 'h2')).toHaveLength(1)
      expect(find(b.props.children, (p) => 'slice' in p && 'pay' in p && 'visits' in p)?.props.headingLevel).toBe(3)
    }
  })
  it('R2-F1: everything reviewed -> no day blocks; visits unreadable -> no day blocks and no Mark all (fail closed)', async () => {
    loadReviews.mockResolvedValue(DAYS.map((d) => mine(d)))
    expect((await page()).dayBlocks).toEqual([])
    loadReviews.mockResolvedValue([])
    loadVisits.mockResolvedValue({ ok: false })
    const r = await page()
    expect(r.dayBlocks).toEqual([])
    expect(r.allSections).toEqual([])
    expect(r.summary).toBeUndefined()
  })
  it('the period stores section reuses the visits this page already loaded (no second period-wide read); a failed load hands it null; a view that never loaded them hands it undefined', async () => {
    const byDay = new Map([['2026-05-02', []]])
    const section = (tree: any) => find(tree, (p) => 'saId' in p && 'periodStart' in p && 'periodEnd' in p)?.props
    loadVisits.mockResolvedValue({ ok: true, byDay })
    expect(section(await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })).visitsByDay).toBe(byDay)
    expect(loadVisits).toHaveBeenCalledTimes(1)
    loadVisits.mockResolvedValue({ ok: false })
    expect(section(await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })).visitsByDay).toBeNull()
    loadVisits.mockRejectedValue(new Error('boom'))
    expect(section(await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })).visitsByDay).toBeNull()
    loadVisits.mockResolvedValue({ ok: true, byDay })
    loadReviews.mockRejectedValue(new Error('boom'))
    expect(section(await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })).visitsByDay).toBe(byDay)
    loadReviews.mockResolvedValue([])
    reviewStatus = 'approved'
    expect(section(await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })).visitsByDay).toBeUndefined()
  })
  it('(g) an approved DMC: no day lock, no review row, links stay', async () => {
    reviewStatus = 'approved'
    const { panel, grid, summary } = await page()
    expect(panel.daysToReview).toBeNull()
    expect(grid.dayReviewStates).toBeNull()
    expect(grid.dayHrefBase).toBe('/dashboard/reports/admin/sa-payroll/dmc-1/day')
    expect(summary).toBeUndefined()
  })
  it("(h) the admin's OWN DMC: no review row, no counter / Mark all, Approve not offered or unlocked; day links stay", async () => {
    dmcSaId = 'emp-1'
    const { panel, grid, summary } = await page()
    expect(summary).toBeUndefined()
    expect(grid.dayReviewStates).toBeNull()
    expect(grid.dayHrefBase).toBe('/dashboard/reports/admin/sa-payroll/dmc-1/day')
    expect(panel.canReview).toBe(false)
    expect(panel.daysToReview).toBeNull()
    expect(loadReviews).not.toHaveBeenCalled()
  })
  it('(h2) a linked account of the SA (own record unreadable): same, no review UI (fail closed)', async () => {
    own = { ok: false }
    const { panel, grid, summary } = await page()
    expect(summary).toBeUndefined()
    expect(grid.dayReviewStates).toBeNull()
    expect(panel.daysToReview).toBeNull()
  })
  it('(h3) a view-only admin (no reports-admin edit): no review UI', async () => {
    access = mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    const { panel, grid, summary } = await page()
    expect(panel.canReview).toBe(false)
    expect(summary).toBeUndefined()
    expect(grid.dayReviewStates).toBeNull()
    expect(panel.daysToReview).toBeNull()
  })
})
