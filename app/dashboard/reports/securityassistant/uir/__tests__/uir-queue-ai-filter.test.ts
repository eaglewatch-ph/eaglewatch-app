// app/dashboard/reports/securityassistant/uir/__tests__/uir-queue-ai-filter.test.ts
//
// Server wiring of the queue's whole-section "AI suggestions" filter (PR 3d-2 Task 6a): QueueSection hands the
// server-computed id set to the PENDING uir_queue_section call only, and getUirSectionIds ("Select all N matching")
// uses the same set and fails CLOSED. listUirAiPendingIds itself is covered in lib/ai-grammar/__tests__/pending.test.ts.
import { describe, it, expect, beforeEach, vi } from 'vitest'

const S1 = 'b2000000-0000-4000-8000-000000000001'
const D1 = 'b3000000-0000-4000-8000-000000000001'
const X = 'a1000000-0000-4000-8000-00000000000a'
const Y = 'a1000000-0000-4000-8000-00000000000b'

const m = vi.hoisted(() => ({
  hint: vi.fn(),
  list: vi.fn(),
  rpc: vi.fn(),
  isAdmin: { value: true },
  scope: vi.fn(),
}))

vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: (...a: unknown[]) => m.hint(...a) }))
vi.mock('@/lib/ai-grammar/pending', () => ({ listUirAiPendingIds: (...a: unknown[]) => m.list(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: (...a: unknown[]) => m.rpc(...a), from: () => ({ select: () => ({ in: async () => ({ data: [] }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [], selectInChunks: async () => [] }))
vi.mock('@/lib/auth', () => ({
  requireSaOrAdmin: async () => ({ isAdmin: m.isAdmin.value, roles: [], storeIds: [], detachmentIds: [] }),
  requireSaOrAdminPage: async () => ({ isAdmin: m.isAdmin.value, roles: [], storeIds: [], detachmentIds: [] }),
  assertSaUirAccess: () => true,
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canEditSection: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionView: async () => ({ ok: true }), requireSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/uir/scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/uir/scope')>()),
  resolveClientUirScopeChecked: (...a: unknown[]) => m.scope(...a),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-04', getRequestNow: () => Date.parse('2026-11-04T12:00:00+08:00') }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../UirApprovalClient', () => ({ default: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => {}) }))

import UirQueueSection from '../_section/QueueSection'
import UirApprovalClient from '../UirApprovalClient'
import { getUirSectionIds } from '../actions'
import { UIR_SECTIONS } from '@/lib/uir/sections'

const row = (id: string) => ({
  id, uir_ref: null, incident_date: '2026-11-01', created_at: '2026-11-01T00:00:00Z', incident_type: 'x', risk_category: 'low',
  review_status: 'pending', store_id: S1, store_name: 's', detachment_id: null, detachment_name: null,
  guard_id: 'g1', guard_name: 'G', total_count: 2,
})

/** The default database: every section answers with rows X and Y; counts/shortfall answer empty. */
function defaultRpc(name: string) {
  if (name === 'uir_queue_section') return { data: [row(X), row(Y)], error: null }
  if (name === 'uir_scope_count') return { data: 0, error: null }
  return { data: [], error: null }
}
const sectionCalls = () => m.rpc.mock.calls.filter((c) => c[0] === 'uir_queue_section').map((c) => c[1] as Record<string, unknown>)
const pendingCalls = () => sectionCalls().filter((a) => a.p_status === 'pending')

function findClient(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === UirApprovalClient) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const f = findClient(k)
    if (f) return f
  }
  return null
}
const render = async (sp: Record<string, string> = {}) =>
  findClient(await UirQueueSection({ searchParams: Promise.resolve(sp), section: UIR_SECTIONS.mcdonalds, tabBar: null })).props

beforeEach(() => {
  m.scope.mockReset().mockResolvedValue({
    ok: true,
    scope: { clientId: 'c1', clientStoreIdsAll: [S1], clientDetachmentIdsAll: [D1], storeIds: [S1], detachmentIds: [D1] },
  })
  m.hint.mockReset().mockResolvedValue(true)
  m.list.mockReset().mockResolvedValue({ ok: true, ids: [X, Y] })
  m.rpc.mockReset().mockImplementation(async (name: string) => defaultRpc(name))
  m.isAdmin.value = true
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('QueueSection: the AI suggestions filter reaches the Pending section ONLY', () => {
  // MUTATION: pass the id set to all four fetchSection calls -> the "no p_only_ids key" assertions go red.
  it('(a) ai=1 + hint true + ids [X,Y]: the pending call carries p_only_ids, the other three carry NO such key', async () => {
    const props = await render({ ai: '1' })
    const calls = sectionCalls()
    expect(calls.map((a) => a.p_status).sort()).toEqual(['approved', 'for_revision', 'pending', 'rejected'])
    for (const a of calls) {
      if (a.p_status === 'pending') expect(a.p_only_ids).toEqual([X, Y])
      else expect('p_only_ids' in a, String(a.p_status)).toBe(false)
    }
    expect(m.list).toHaveBeenCalledTimes(1)
    expect(m.list).toHaveBeenCalledWith({ storeIds: [S1], detachmentIds: [D1] })
    expect(props.aiFilter).toBe(true)
    expect(props.aiFilterUnavailable).toBe(false)
  })

  // MUTATION: drop `&& aiReviewHint` from the aiFilter condition -> list is called / p_only_ids sent, red.
  it('(b) ai=1 + hint FALSE: no id-set computation, no p_only_ids, aiFilter false', async () => {
    m.hint.mockResolvedValue(false)
    const props = await render({ ai: '1' })
    expect(m.list).not.toHaveBeenCalled()
    expect(sectionCalls().every((a) => !('p_only_ids' in a))).toBe(true)
    expect(props.aiFilter).toBe(false)
    expect(props.aiFilterUnavailable).toBe(false)
  })

  // MUTATION: compute the set whenever the hint is true -> list is called, red.
  it('(c) ai absent (or not exactly "1"): the id set is never computed', async () => {
    for (const sp of [{}, { ai: '0' }, { ai: 'true' }] as Record<string, string>[]) {
      m.list.mockClear()
      const props = await render(sp)
      expect(m.list).not.toHaveBeenCalled()
      expect(props.aiFilter).toBe(false)
    }
    expect(sectionCalls().every((a) => !('p_only_ids' in a))).toBe(true)
  })

  // MUTATION: send the empty array to the RPC (or skip the empty-guard) -> a pending call exists, red.
  it('(d) ids []: the Pending section is empty WITHOUT calling the RPC for it', async () => {
    m.list.mockResolvedValue({ ok: true, ids: [] })
    const props = await render({ ai: '1' })
    expect(pendingCalls()).toHaveLength(0)
    expect(sectionCalls()).toHaveLength(3)   // the other sections still load
    expect(props.pending).toEqual([])
    expect(props.counts.pending).toBe(0)
    expect(props.aiFilter).toBe(true)
    expect(props.aiFilterUnavailable).toBe(false)
  })

  // MUTATION: treat { ok:false } as "no matches" (ids []) -> no unfiltered call and no notice, red.
  it('(e) { ok:false }: an UNFILTERED pending call and aiFilterUnavailable', async () => {
    m.list.mockResolvedValue({ ok: false })
    const props = await render({ ai: '1' })
    expect(pendingCalls()).toHaveLength(1)
    expect('p_only_ids' in pendingCalls()[0]).toBe(false)
    expect(props.pending.map((r: { id: string }) => r.id)).toEqual([X, Y])
    expect(props.aiFilterUnavailable).toBe(true)
  })

  // MUTATION: ignore `.error` on the filtered call (render its empty data) -> pending is empty and no rerun, red.
  it('h19: the filtered RPC erroring (migration not applied / stale schema cache) re-runs UNFILTERED with the notice', async () => {
    m.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) =>
      name === 'uir_queue_section' && args.p_only_ids
        ? { data: null, error: { message: 'Could not find the function public.uir_queue_section(...)' } }
        : defaultRpc(name))
    const props = await render({ ai: '1' })
    const calls = pendingCalls()
    expect(calls).toHaveLength(2)
    expect(calls[0].p_only_ids).toEqual([X, Y])
    expect('p_only_ids' in calls[1]).toBe(false)
    expect(props.pending.map((r: { id: string }) => r.id)).toEqual([X, Y])
    expect(props.counts.pending).toBe(2)
    expect(props.aiFilterUnavailable).toBe(true)
  })

  it('h19: if even the unfiltered rerun fails the section is empty (as before) and nothing throws', async () => {
    m.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) =>
      name === 'uir_queue_section' && args.p_status === 'pending' ? { data: null, error: { message: 'down' } } : defaultRpc(name))
    const props = await render({ ai: '1' })
    expect(props.pending).toEqual([])
    expect(props.aiFilterUnavailable).toBe(true)
  })
})

describe('getUirSectionIds ("Select all N matching"): same set, fails CLOSED', () => {
  const filters = { dir: 'desc' as const }

  // MUTATION: drop the ...(onlyIds ? { p_only_ids } : {}) spread -> the rpc is called without p_only_ids, red.
  it('(f) ai:true + hint true: re-checks the hint, uses the SAME id set via p_only_ids, returns only those ids', async () => {
    m.rpc.mockResolvedValue({ data: [{ id: X, total_count: 1 }], error: null })
    const out = await getUirSectionIds('pending', { ...filters, ai: true }, 'mcdonalds')
    expect(m.hint).toHaveBeenCalledWith('uir_review')
    expect(m.list).toHaveBeenCalledWith({ storeIds: [S1], detachmentIds: [D1] })
    expect(m.rpc.mock.calls[0][1].p_only_ids).toEqual([X, Y])
    expect(out).toEqual({ ids: [X], capped: false, total: 1 })
  })

  // MUTATION: on { ok:false } fall back to the unfiltered call -> ids come back, red.
  it('(f) { ok:false }: a fixed error and NO ids, never the unfiltered list; the rpc is not called', async () => {
    m.list.mockResolvedValue({ ok: false })
    const out = await getUirSectionIds('pending', { ...filters, ai: true }, 'mcdonalds')
    expect(out.ids).toEqual([])
    expect(out.error).toBe("Couldn't load the AI suggestions filter. Try again.")
    expect(m.rpc).not.toHaveBeenCalled()
  })

  // MUTATION: gate on the client flag alone (skip the server hint) -> ids come back for a viewer who may not review, red.
  it('(f) hint FALSE while the client says ai:true: same error, no ids, no id-set computation, no rpc (a client cannot lie its way in)', async () => {
    m.hint.mockResolvedValue(false)
    const out = await getUirSectionIds('pending', { ...filters, ai: true }, 'mcdonalds')
    expect(out.ids).toEqual([])
    expect(out.error).toBe("Couldn't load the AI suggestions filter. Try again.")
    expect(m.list).not.toHaveBeenCalled()
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('(f) ids []: nothing matches -> empty result without an rpc call and without an error', async () => {
    m.list.mockResolvedValue({ ok: true, ids: [] })
    const out = await getUirSectionIds('pending', { ...filters, ai: true }, 'mcdonalds')
    expect(out).toEqual({ ids: [], capped: false, total: 0 })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  // MUTATION: on an rpc error with p_only_ids retry unfiltered -> ids come back, red.
  it('(f) the filtered rpc erroring: error, NO ids, no unfiltered retry', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'x' } })
    const out = await getUirSectionIds('pending', { ...filters, ai: true }, 'mcdonalds')
    expect(out.ids).toEqual([])
    expect(out.error).toBe("Couldn't load the AI suggestions filter. Try again.")
    expect(m.rpc).toHaveBeenCalledTimes(1)
  })

  it('unfiltered ids come back ONLY when ai is not true: no hint call, no id set, no p_only_ids', async () => {
    m.rpc.mockResolvedValue({ data: [{ id: X, total_count: 2 }, { id: Y, total_count: 2 }], error: null })
    for (const ai of [undefined, false]) {
      m.rpc.mockClear(); m.hint.mockClear()
      const out = await getUirSectionIds('pending', { ...filters, ...(ai === undefined ? {} : { ai }) }, 'mcdonalds')
      expect(out.ids).toEqual([X, Y])
      expect(out.error).toBeUndefined()
      expect(m.hint).not.toHaveBeenCalled()
      expect(m.list).not.toHaveBeenCalled()
      expect('p_only_ids' in m.rpc.mock.calls[0][1]).toBe(false)
    }
  })

  it('the filter is Pending-only: ai:true on another section changes nothing', async () => {
    m.rpc.mockResolvedValue({ data: [{ id: X, total_count: 1 }], error: null })
    const out = await getUirSectionIds('approved', { ...filters, ai: true }, 'mcdonalds')
    expect(out.ids).toEqual([X])
    expect(m.list).not.toHaveBeenCalled()
    expect('p_only_ids' in m.rpc.mock.calls[0][1]).toBe(false)
  })
})

// A2: a failed client-scope lookup must not become "no client restriction" (the catch-all would drop its exclusion and
// read every client). Both callers fail CLOSED and make no read.
// MUTATION: ignore ok:false in QueueSection (use scopeRes.scope anyway) or in getUirSectionIds -> the matching test is red.
describe('client scope lookup failure fails CLOSED', () => {
  beforeEach(() => m.scope.mockResolvedValue({ ok: false }))

  it('QueueSection throws (error boundary) and reads nothing', async () => {
    await expect(render({})).rejects.toThrow('UIR client scope unavailable')
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.list).not.toHaveBeenCalled()
  })

  it('getUirSectionIds returns its fixed error and NO ids, without any read', async () => {
    const out = await getUirSectionIds('pending', {}, 'mcdonalds')
    expect(out).toEqual({ ids: [], capped: false, total: 0, error: 'Could not load the full match list.' })
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.list).not.toHaveBeenCalled()
  })
})
