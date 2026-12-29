import { describe, it, expect, beforeEach, vi } from 'vitest'

// A covering SA's compliance board lists the guards of the sites they cover ON THE REPORT DAY, labelled view-only; own rows are
// unchanged and a non-coverer's read is exactly the own scope. The view and the guard_uirs read are RLS-bound (the policies apply
// each window's dates), so the app only widens the detachment list, bounded to the one report day.
const m = vi.hoisted(() => ({
  hint: false,
  windows: { value: { ok: true, windows: [] } as { ok: boolean; windows?: Array<{ detachmentId: string; from: string; until: string }> } },
  windowBounds: [] as unknown[],
  orArgs: [] as string[],
  viewRows: [] as Array<Record<string, unknown>>,
  viewError: null as { message: string } | null,
  /** null = the function returns the view's own count for every listed guard-day. */
  countRows: null as Array<Record<string, unknown>> | null,
  countError: null as { message: string } | null,
  rpcCalls: [] as Array<[string, unknown]>,
  uirRows: [] as Array<Record<string, unknown>>,
  classified: [] as string[][],
  clients: [{ id: 'c1', name: 'McDonalds', uirs_required: true, uirs_required_since: null }] as Array<Record<string, unknown>>,
}))
vi.mock('@/lib/coverage-windows', () => ({
  loadViewerCoverageWindows: async (_s: unknown, _u: string, bounds: unknown) => { m.windowBounds.push(bounds); return m.windows.value },
}))
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: async () => false }))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: async () => m.hint }))
vi.mock('@/lib/ai-grammar/pending', () => ({
  classifyPendingRows: async (_k: string, rows: Array<{ id: string }>) => {
    m.classified.push(rows.map((r) => r.id))
    return { counts: Object.fromEntries(rows.map((r) => [r.id, 1])), fields: {} }
  },
}))
function builder(table: string) {
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === 'then') return (ok: (v: unknown) => void) => ok({ data: table === 'v_uir_shortfall_daily' ? m.viewRows : table === 'clients' ? m.clients : [], error: table === 'v_uir_shortfall_daily' ? m.viewError : null })
      if (k === 'range') return () => Promise.resolve({ data: table === 'guard_uirs' ? m.uirRows : [], error: null, status: 200 })
      if (k === 'or') return (arg: string) => { m.orArgs.push(arg); return self }
      return () => self
    },
  })
  return self
}
function countsRpc(fn: string, args: unknown) {
  m.rpcCalls.push([fn, args])
  const rows = m.countRows ?? m.viewRows.map((r) => ({ guard_id: r.guard_id, duty_date: r.report_date, uir_count: r.uir_count }))
  const self = { order: () => self, range: async () => ({ data: m.countError ? null : rows, error: m.countError, status: 200 }) }
  return self
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t), rpc: countsRpc }) }))
const sa = { userId: 'sa-1', isAdmin: false, roles: ['sa'], stores: [], storeIds: ['store-own'], detachmentIds: ['det-own'], headClientIds: [], ownStoreIds: ['store-own'], ownDetachmentIds: ['det-own'] }
vi.mock('@/lib/auth', () => ({
  requireSaOrAdminPage: async () => sa,
  assertSaUirAccess: (a: { isAdmin?: boolean; storeIds: string[]; detachmentIds: string[] }, s?: string | null, d?: string | null) =>
    !!a.isAdmin || (!!s && a.storeIds.includes(s)) || (!!d && a.detachmentIds.includes(d)),
}))
vi.mock('@/lib/uir/scope', () => ({
  resolveClientUirScopeChecked: async () => ({
    ok: true,
    scope: { clientId: 'c1', isCatchAll: false, excludedClientIds: [], storeIds: ['store-own'], detachmentIds: ['det-own'], clientStoreIdsAll: ['store-own'], clientDetachmentIdsAll: ['det-own', 'det-cov', 'det-x'] },
  }),
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-04' }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../compliance/UirComplianceDashboard', () => ({ default: () => null }))

import UirComplianceSection from '../ComplianceSection'
import UirComplianceDashboard from '../../compliance/UirComplianceDashboard'
import { UIR_SECTIONS } from '@/lib/uir/sections'

function findDashboard(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === UirComplianceDashboard) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const f = findDashboard(k)
    if (f) return f
  }
  return null
}
const run = async (date: string | string[] = '2026-11-03', section = UIR_SECTIONS.mcdonalds) => findDashboard(await UirComplianceSection({
  searchParams: Promise.resolve({ date }), section, tabBar: null,
})).props
const vrow = (guard_id: string, store_id: string, detachment_id: string | null) =>
  ({ guard_id, full_name: guard_id, guard_code: null, store_id, store_name: null, detachment_id, detachment_name: null, report_date: '2026-11-03', uir_count: 0 })

beforeEach(() => {
  m.hint = false
  m.windows.value = { ok: true, windows: [] }
  m.windowBounds.length = 0
  m.orArgs.length = 0
  m.classified.length = 0
  m.uirRows = []
  m.viewError = null
  m.countRows = null
  m.countError = null
  m.rpcCalls.length = 0
  m.clients = [{ id: 'c1', name: 'McDonalds', uirs_required: true, uirs_required_since: null }]
  m.viewRows = [vrow('g-own', 'store-own', 'det-own'), vrow('g-cov', 'store-x', 'det-cov'), vrow('g-cov-ownstore', 'store-own', 'det-cov')]
})

describe('UIR compliance board for a covering SA', () => {
  it('lists the covered site for the report day, view-only, and leaves own rows unmarked', async () => {
    m.windows.value = { ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' },
      { detachmentId: 'det-own', from: '2026-11-01', until: '2026-11-10' },   // already own: not added
      { detachmentId: 'det-x', from: '2026-11-10', until: '2026-11-12' },     // window does not include the report day
      { detachmentId: 'det-elsewhere', from: '2026-11-01', until: '2026-11-10' }, // another client: never asked about
    ] }
    const props = await run('2026-11-03')
    // the coverage read is bounded to the report day plus the next (R2-F3: a window that continues on the next day is one stretch)
    expect(m.windowBounds).toEqual([{ from: '2026-11-03', to: '2026-11-04' }])
    // the viewer filter keeps the own scope and adds ONLY the covered detachment
    expect(m.orArgs).toHaveLength(1)
    expect(m.orArgs[0]).toContain('detachment_id.in.(det-cov)')
    expect(m.orArgs[0]).toContain('store_id.in.(store-own)')
    expect(m.orArgs[0]).not.toContain('det-x')
    expect(props.rows.map((r: { guard_id: string; view_only?: boolean }) => [r.guard_id, !!r.view_only])).toEqual([
      ['g-own', false], ['g-cov', true], ['g-cov-ownstore', true],   // #2170: filed at the covered site from an own store is still view-only
    ])
  })

  it('R1-B3: on a window\'s FINAL day the covered site is not asked about (its night-shift UIRs are hidden by RLS: no confirmed miss)', async () => {
    m.windows.value = { ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-03' }] }
    const props = await run('2026-11-03')
    expect(m.orArgs[0]).not.toContain('det-cov')
    expect(props.rows.every((r: { view_only?: boolean }) => !r.view_only)).toBe(true)
    // R2-B1: an own-home-store guard AT the covered site (readable through the store arm and the coverage window) is not an own row
    // either: it is dropped, never counted unmarked in the viewer's own tallies
    expect(props.rows.map((r: { guard_id: string }) => r.guard_id)).toEqual(['g-own'])
    // the day before the final day is still read
    m.orArgs.length = 0
    await run('2026-11-02')
    expect(m.orArgs[0]).toContain('detachment_id.in.(det-cov)')
  })

  it('R2-F3: back-to-back windows on one site are one stretch: the first window\'s last day keeps the site; a lone window\'s final day drops it', async () => {
    m.windows.value = { ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-04' },
      { detachmentId: 'det-cov', from: '2026-11-05', until: '2026-11-12' },
    ] }
    const props = await run('2026-11-04')
    expect(m.orArgs[0]).toContain('detachment_id.in.(det-cov)')
    expect(props.rows.map((r: { guard_id: string; view_only?: boolean }) => [r.guard_id, !!r.view_only])).toEqual([
      ['g-own', false], ['g-cov', true], ['g-cov-ownstore', true],
    ])
    // the stretch's true last day drops it
    m.orArgs.length = 0
    const last = await run('2026-11-12')
    expect(m.orArgs[0]).not.toContain('det-cov')
    expect(last.rows.map((r: { guard_id: string }) => r.guard_id)).toEqual(['g-own'])
  })

  it('a non-coverer sees nothing new: the own filter, no view-only rows', async () => {
    m.viewRows = [vrow('g-own', 'store-own', 'det-own')]
    const props = await run()
    expect(m.orArgs).toHaveLength(1)
    expect(m.orArgs[0]).not.toContain('detachment_id.in.(det-cov')
    expect(props.rows.every((r: { view_only?: boolean }) => !r.view_only)).toBe(true)
  })

  it.each([['abc'], ['2026-13-40'], ['2026-02-30'], [['2026-11-03', '2026-11-02']]])('a malformed ?date= (%j) falls back to today instead of crashing the board for a non-admin', async (date) => {
    const props = await run(date as string | string[])
    // today is 2026-11-04 in this file's request clock; without the fallback addDaysPHT(<garbage>, 1) throws RangeError.
    expect(m.windowBounds).toEqual([{ from: '2026-11-04', to: '2026-11-05' }])
    expect(props.rows.length).toBeGreaterThan(0)
  })

  it('a failed coverage read degrades to the own board', async () => {
    m.windows.value = { ok: false }
    await run()
    expect(m.orArgs[0]).not.toContain('det-cov')
  })

  it('the "needs AI review" marker also reaches a covered-site pending UIR on that day', async () => {
    m.hint = true
    m.windows.value = { ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' }] }
    m.uirRows = [
      { id: 'u-own', guard_id: 'g-own', store_id: 'store-own', detachment_id: 'det-own' },
      { id: 'u-cov', guard_id: 'g-cov', store_id: 'store-x', detachment_id: 'det-cov' },
      { id: 'u-other', guard_id: 'g-other', store_id: 'store-y', detachment_id: 'det-other' },
    ]
    const props = await run()
    expect(m.classified).toEqual([['u-own', 'u-cov']])
    expect(props.aiReview).toEqual({ guardIds: ['g-own', 'g-cov'], uirCount: 2 })
  })
})

// "UIRs required" on the board: the view drops OFF clients in SQL; the page says why a section is empty and explains a day before the switch-on day.
describe('UIR compliance board: UIRs required note', () => {
  it('Planet Sports with no required client: the section note replaces the board (the dashboard keeps its date picker) and the section key rides along', async () => {
    m.clients = [{ id: 'c2', name: 'Planet Sports', uirs_required: false, uirs_required_since: null }]
    const p = await run('2026-11-03', UIR_SECTIONS['planet-sports'])
    expect(p.notRequiredNote).toBe("UIRs aren't required for Planet Sports.")
    expect(p.sectionKey).toBe('planet-sports')
    expect(p.basePath).toBe(UIR_SECTIONS['planet-sports'].basePath)
  })
  it('the catch-all with one required client (other clients OFF): no note, the board shows the required client\'s rows', async () => {
    m.clients = [{ id: 'c9', name: 'Acme', uirs_required: true, uirs_required_since: null }, { id: 'c8', name: 'McDonalds', uirs_required: true, uirs_required_since: null }]
    const p = await run('2026-11-03', UIR_SECTIONS.other)
    expect(p.notRequiredNote).toBeNull()
    expect(p.rows.length).toBeGreaterThan(0)
  })
  it('McDonald\'s ON since NULL: no note at all (unchanged)', async () => {
    const p = await run()
    expect(p.notRequiredNote).toBeNull()
    expect(p.beforeSinceNote).toBeNull()
  })
  it('a picked day before the client\'s switch-on day says UIRs are counted from that day; the day itself and later do not', async () => {
    m.clients = [{ id: 'c1', name: 'McDonalds', uirs_required: true, uirs_required_since: '2026-11-10' }]
    expect((await run('2026-11-03')).beforeSinceNote).toBe("UIRs are counted for McDonald's from 10 Nov 2026.")
    expect((await run('2026-11-10')).beforeSinceNote).toBeNull()
  })
})

// Issue 411: the view counts only the UIRs the viewer's own row security shows, so the board takes each guard-day's count at ANY site.
describe('UIR compliance board: counts from any site', () => {
  it('shows the any-site count for a UIR filed at another SA\'s site, and leaves out a guard-day with no returned row', async () => {
    m.viewRows = [vrow('g-own', 'store-own', 'det-own'), { ...vrow('g-two', 'store-own', 'det-own'), uir_count: 1 }]
    m.countRows = [{ guard_id: 'g-own', duty_date: '2026-11-03', uir_count: 2 }]
    const p = await run()
    expect(p.rows.map((r: { guard_id: string; uir_count: number }) => [r.guard_id, r.uir_count])).toEqual([['g-own', 2]])
    // every guard on screen is asked about, not only the short ones
    expect(m.rpcCalls).toEqual([['uir_guard_day_counts', { p_guard_ids: ['g-own', 'g-two'], p_from: '2026-11-03', p_to: '2026-11-03' }]])
  })

  it.each([['board read', 'viewError'], ['count read', 'countError']] as const)('a failed %s throws, never an empty or uncorrected board', async (_label, key) => {
    m[key] = { message: 'boom' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(run()).rejects.toThrow('UIR compliance board unavailable')
    spy.mockRestore()
  })
})
