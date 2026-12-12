import { describe, it, expect, beforeEach, vi } from 'vitest'

// Wiring: the server component asks uirAiRatesHint() and hands the answer to the dashboard as aiRatesHint.
const hint = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/uir-review-hint', () => ({ uirAiRatesHint: () => hint() }))
const audience = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: () => audience() }))

// A thenable, chainable query builder: every method returns itself, awaiting yields an empty result.
// Every method call is recorded so a test can see which filters reached the query.
const calls = vi.hoisted(() => [] as Array<[string, unknown[]]>)
const builder: any = new Proxy({}, {
  get: (_t, k) => (k === 'then'
    ? (res: (v: unknown) => void) => res({ data: [], count: 0, error: null })
    : (...a: unknown[]) => { calls.push([String(k), a]); return builder }),
})
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => builder }) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => ({ isAdmin: true, roles: [], stores: [], storeIds: [], detachmentIds: [] }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canEditSection: () => true }))
const scopeResult = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@/lib/uir/scope', () => ({
  resolveClientUirScopeChecked: async () => scopeResult.value,
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-03' }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../approved/ApprovedUirDashboard', () => ({ default: () => null }))

import UirApprovedSection from '../ApprovedSection'
import ApprovedUirDashboard from '../../approved/ApprovedUirDashboard'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { approvedRatesWindow, ratesRangeFor } from '@/lib/ai-grammar/rates-range'

function findDashboard(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === ApprovedUirDashboard) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const f = findDashboard(k)
    if (f) return f
  }
  return null
}
const run = async (sp: Record<string, string | string[] | undefined> = {}) => findDashboard(await UirApprovedSection({
  searchParams: Promise.resolve(sp), section: UIR_SECTIONS.mcdonalds, tabBar: null,
}))

const GOOD_SCOPE = { ok: true, scope: { storeIds: [], clientDetachmentIdsAll: [], clientStoreIdsAll: [], clientId: 'c1' } }

beforeEach(() => { scopeResult.value = GOOD_SCOPE; calls.length = 0; hint.mockReset(); audience.mockReset(); audience.mockResolvedValue(false) })

// MUTATION: drop the aiRatesHint prop (or hard-code it) -> one of these goes red.
describe('ApprovedSection wiring', () => {
  it('uirAiRatesHint() false ⇒ aiRatesHint={false}', async () => {
    hint.mockResolvedValue(false)
    expect((await run()).props.aiRatesHint).toBe(false)
  })
  it('uirAiRatesHint() true ⇒ aiRatesHint={true}', async () => {
    hint.mockResolvedValue(true)
    expect((await run()).props.aiRatesHint).toBe(true)
  })
})

// MUTATION: hard-code showCoaching true (or drop the prop) -> one of these goes red.
describe('ApprovedSection coaching wiring', () => {
  it('uirCoachingAudience() false ⇒ showCoaching={false}', async () => {
    audience.mockResolvedValue(false)
    expect((await run()).props.showCoaching).toBe(false)
  })
  it('uirCoachingAudience() true ⇒ showCoaching={true}', async () => {
    audience.mockResolvedValue(true)
    expect((await run()).props.showCoaching).toBe(true)
  })
})

// 3d-2 (f): a junk from/to used to reach the query (phtDayStart/phtDayEnd into a timestamptz filter) and the page showed its error
// screen. The section now hands the dashboard, and the queries, only real days; the rates window is built from the cleaned values.
// MUTATION: pass the raw from/to through (parseApprovedUirParams without the day check) -> the junk rows are red.
describe('ApprovedSection from/to validation', () => {
  const approvedAtFilters = () => calls.filter(([m, a]) => (m === 'gte' || m === 'lte') && a[0] === 'approved_at')
  it.each([
    ['garbage to', { to: 'garbage' }],
    ['impossible from', { from: '2026-02-31' }],
    ['month 13 from', { from: '2026-13-01' }],
    ['both junk', { from: 'x', to: '2026-02-31' }],
  ])('%s: the bound is dropped, no approved_at filter is applied, and the AI-rates window stays valid', async (_n, sp) => {
    hint.mockResolvedValue(true)
    const dash = await run(sp)
    expect(dash.props.filters.from).toBeUndefined()
    expect(dash.props.filters.to).toBeUndefined()
    expect(approvedAtFilters()).toEqual([])
    const w = approvedRatesWindow(dash.props.filters, '2026-11-03')
    expect(ratesRangeFor(w.from, w.to).kind).toBe('ok')
  })

  it('valid bounds pass through to the dashboard and the query as the viewer set them', async () => {
    const dash = await run({ from: '2026-03-01', to: '2026-03-31' })
    expect(dash.props.filters).toMatchObject({ from: '2026-03-01', to: '2026-03-31' })
    expect(approvedAtFilters()).toContainEqual(['gte', ['approved_at', '2026-03-01T00:00:00+08:00']])
    expect(approvedAtFilters()).toContainEqual(['lte', ['approved_at', '2026-03-31T23:59:59.999+08:00']])
  })

  it('a junk bound beside a valid one keeps only the valid one', async () => {
    const dash = await run({ from: '2026-03-01', to: '2026-02-31' })
    expect(dash.props.filters).toMatchObject({ from: '2026-03-01', to: undefined })
    expect(approvedAtFilters().length).toBeGreaterThan(0)
    expect(approvedAtFilters().every(([m]) => m === 'gte')).toBe(true)
  })

  it('from after to is passed through as today (an empty result), not swapped or dropped', async () => {
    const dash = await run({ from: '2026-06-30', to: '2026-06-01' })
    expect(dash.props.filters).toMatchObject({ from: '2026-06-30', to: '2026-06-01' })
    expect(ratesRangeFor(...(Object.values(approvedRatesWindow(dash.props.filters, '2026-11-03')) as [string, string])).kind).toBe('invalid')
  })
})

// A2: a failed client-scope lookup must not become "no client restriction" - the page fails closed (throws to the error
// boundary) and never reaches an unscoped read.
// MUTATION: ignore ok:false in ApprovedSection (use scopeRes.scope anyway) -> red.
describe('ApprovedSection client scope failure', () => {
  it('resolver { ok:false } ⇒ the page throws and no guard_uirs read is made', async () => {
    scopeResult.value = { ok: false }
    await expect(run()).rejects.toThrow('UIR client scope unavailable')
    expect(calls).toEqual([])
  })
})
