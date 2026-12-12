// Server half of the Compliance "Needs AI review" marker (plan Task 13): who gets the data, what the one-day read
// carries, and that every failure is `{ unavailable: true }` rather than "nothing pending".
import { describe, it, expect, beforeEach, vi } from 'vitest'

const S1 = 'b2000000-0000-4000-8000-000000000001'
const S2 = 'b2000000-0000-4000-8000-000000000002'

const m = vi.hoisted(() => ({
  hint: vi.fn(),
  classify: vi.fn(),
  checked: vi.fn(),
  access: { value: {} as Record<string, unknown> },
  rows: { value: [] as Record<string, unknown>[] },
  readError: { value: null as unknown },
  reads: [] as Array<{ table: string; calls: Array<[string, ...unknown[]]> }>,
  tables: [] as string[],
  filtered: [] as Array<{ table: string; scope: unknown }>,
}))

vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: async () => false }))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: (...a: unknown[]) => m.hint(...a) }))
vi.mock('@/lib/ai-grammar/pending', () => ({ classifyPendingRows: (...a: unknown[]) => m.classify(...a) }))

// A recording chain per table; guard_uirs resolves its rows (or an error) at `.range()`, every other table is empty.
function builder(table: string) {
  const rec = { table, calls: [] as Array<[string, ...unknown[]]> }
  m.tables.push(table)
  if (table === 'guard_uirs') m.reads.push(rec)
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === 'table') return table
      if (k === 'then') return (ok: (v: unknown) => void) => ok({ data: [], error: null })
      if (k === 'range') {
        return () => Promise.resolve(table === 'guard_uirs'
          ? { data: m.readError.value ? null : m.rows.value, error: m.readError.value, status: 200 }
          : { data: [], error: null, status: 200 })
      }
      return (...args: unknown[]) => { rec.calls.push([k, ...args]); return self }
    },
  })
  return self
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/auth', () => ({
  requireSaOrAdminPage: async () => m.access.value,
  // the real rule (lib/auth.ts assertSaUirAccess), kept literal so a dropped check is a real drop
  assertSaUirAccess: (a: { isAdmin?: boolean; storeIds: string[]; detachmentIds: string[] }, s?: string | null, d?: string | null) =>
    !!a.isAdmin || (!!s && a.storeIds.includes(s)) || (!!d && a.detachmentIds.includes(d)),
}))
vi.mock('@/lib/uir/scope', () => ({
  resolveClientUirScopeChecked: (...a: unknown[]) => m.checked(...a),
  applyUirClientFilter: (q: { table: string }, scope: unknown) => { m.filtered.push({ table: q.table, scope }); return q },
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-04' }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../compliance/UirComplianceDashboard', () => ({ default: () => null }))

import UirComplianceSection from '../ComplianceSection'
import UirComplianceDashboard from '../../compliance/UirComplianceDashboard'
import { UIR_SECTIONS, type UirSectionDef } from '@/lib/uir/sections'

const SCOPE = {
  clientId: 'c1', isCatchAll: false, excludedClientIds: [] as string[],
  storeIds: [] as string[], detachmentIds: [] as string[], clientStoreIdsAll: [] as string[], clientDetachmentIdsAll: [] as string[],
}
const uir = (id: string, guard: string, store: string | null, det: string | null = null) =>
  ({ id, guard_id: guard, store_id: store, detachment_id: det, who_text: 'x' })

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
const run = async (section: UirSectionDef = UIR_SECTIONS.mcdonalds, date?: string) =>
  findDashboard(await UirComplianceSection({
    searchParams: Promise.resolve(date ? { date } : {}), section, tabBar: null,
  })).props
const uirReads = () => m.reads.filter((r) => r.table === 'guard_uirs')

beforeEach(() => {
  vi.clearAllMocks()
  m.hint.mockResolvedValue(true)
  m.classify.mockResolvedValue({ counts: {}, fields: {} })
  m.checked.mockResolvedValue({ ok: true, scope: SCOPE })
  m.access.value = { isAdmin: true, stores: [], storeIds: [], detachmentIds: [] }
  m.rows.value = []
  m.readError.value = null
  m.reads.length = 0
  m.tables.length = 0
  m.filtered.length = 0
})

describe('ComplianceSection AI review data', () => {
  // MUTATION: skip the hint gate (always read) -> red.
  it('hint false ⇒ no guard_uirs read, no classifier call, aiReview = null', async () => {
    m.hint.mockResolvedValue(false)
    const props = await run()
    expect(props.aiReview).toBeNull()
    expect(uirReads()).toHaveLength(0)
    expect(m.classify).not.toHaveBeenCalled()
    expect(m.hint).toHaveBeenCalledWith('uir_review')
  })

  // MUTATIONS: drop the scope filter; use UTC day bounds (T00:00:00Z) instead of PHT -> red.
  it('hint true ⇒ one pending, non-deleted, one-PHT-day read under the checked client scope', async () => {
    await run(UIR_SECTIONS.mcdonalds, '2026-11-03')
    const [read] = uirReads()
    const calls = read.calls
    expect(calls).toContainEqual(['eq', 'review_status', 'pending'])
    expect(calls).toContainEqual(['is', 'deleted_at', null])
    const gte = calls.find((c) => c[0] === 'gte')!, lt = calls.find((c) => c[0] === 'lt')!
    expect([gte[1], lt[1]]).toEqual(['incident_date', 'incident_date'])
    // exact PHT day: [2026-11-03 00:00 PHT, 2026-11-04 00:00 PHT) = [11-02T16:00Z, 11-03T16:00Z)
    expect(new Date(gte[2] as string).toISOString()).toBe('2026-11-02T16:00:00.000Z')
    expect(new Date(lt[2] as string).toISOString()).toBe('2026-11-03T16:00:00.000Z')
    // the bound is exclusive next-day start: the last instant of the day is in, midnight next day is out
    const inDay = (iso: string) => Date.parse(iso) >= Date.parse(gte[2] as string) && Date.parse(iso) < Date.parse(lt[2] as string)
    expect(inDay('2026-11-03T23:59:59.9995+08:00')).toBe(true)
    expect(inDay('2026-11-04T00:00:00+08:00')).toBe(false)
    // the client hard scope was applied to THIS read
    expect(m.filtered).toContainEqual({ table: 'guard_uirs', scope: SCOPE })
    // ordered by id through fetchAllRows (h17/h18)
    expect(calls.some((c) => c[0] === 'order' && c[1] === 'id')).toBe(true)
  })

  it('an access-denied row is dropped before classification', async () => {
    m.access.value = { isAdmin: false, stores: [], storeIds: [S1], detachmentIds: [], headClientIds: [], ownStoreIds: [S1], ownDetachmentIds: [] }
    m.rows.value = [uir('u1', 'g1', S1), uir('u2', 'g2', S2)]
    m.classify.mockResolvedValue({ counts: { u1: 1, u2: 1 }, fields: {} })
    const props = await run()
    expect(m.classify.mock.calls[0][1].map((r: { id: string }) => r.id)).toEqual(['u1'])
    expect(props.aiReview).toEqual({ guardIds: ['g1'], uirCount: 1 })
  })

  it('returns only guards with an undecided suggestion, de-duplicated, and the UIR count', async () => {
    m.rows.value = [uir('u1', 'g1', S1), uir('u2', 'g1', S1), uir('u3', 'g2', S1), uir('u4', 'g3', S1)]
    m.classify.mockResolvedValue({ counts: { u1: 1, u2: 2, u4: 1 }, fields: {} })
    const props = await run()
    expect(m.classify.mock.calls[0][0]).toBe('uir')
    expect(props.aiReview).toEqual({ guardIds: ['g1', 'g3'], uirCount: 3 })
  })

  it('nothing pending ⇒ an empty (not unavailable) result', async () => {
    m.rows.value = [uir('u1', 'g1', S1)]
    expect((await run()).aiReview).toEqual({ guardIds: [], uirCount: 0 })
  })

  // MUTATION: treat a failure as "no rows / nothing pending" -> every case below goes red.
  describe('failures are { unavailable: true }, never "nothing pending"', () => {
    let spy: ReturnType<typeof vi.spyOn>
    beforeEach(() => { spy = vi.spyOn(console, 'error').mockImplementation(() => {}) })

    it('a .error on the read: unavailable + the constant log', async () => {
      m.readError.value = { message: 'boom', code: '57014' }
      expect((await run()).aiReview).toEqual({ unavailable: true })
      expect(spy).toHaveBeenCalledWith('[uir-compliance] ai review markers failed', { error: expect.anything() })
      expect(m.classify).not.toHaveBeenCalled()
    })

    it('a thrown classifier: unavailable + the constant log', async () => {
      m.rows.value = [uir('u1', 'g1', S1)]
      m.classify.mockRejectedValue(new Error('chunk failed'))
      expect((await run()).aiReview).toEqual({ unavailable: true })
      expect(spy).toHaveBeenCalledWith('[uir-compliance] ai review markers failed', { error: expect.any(Error) })
    })
  })
})

// A2: the page's own scope is the checked one: a failed lookup must not become "no client restriction".
// MUTATION: ignore ok:false in ComplianceSection (use scopeRes.scope anyway) -> red.
describe('ComplianceSection client scope failure', () => {
  it('resolver { ok:false } ⇒ the page throws; no shortfall read, no AI read, no classification', async () => {
    m.checked.mockResolvedValue({ ok: false })
    await expect(run()).rejects.toThrow('UIR client scope unavailable')
    expect(m.tables).toEqual([])
    expect(m.classify).not.toHaveBeenCalled()
  })
})

// The three section pages all render this component with their own `section`: the prop that carries the section's own
// queue route must be threaded for each.
describe('ComplianceSection wiring', () => {
  it.each(Object.values(UIR_SECTIONS))('$key: the dashboard gets the section\'s basePath and the AI review result', async (section) => {
    m.rows.value = [uir('u1', 'g1', S1)]
    m.classify.mockResolvedValue({ counts: { u1: 1 }, fields: {} })
    const props = await run(section)
    expect(props.basePath).toBe(section.basePath)
    expect(props.aiReview).toEqual({ guardIds: ['g1'], uirCount: 1 })
    expect(m.checked.mock.calls[0][2]).toBe(section.clientName)
  })
})
