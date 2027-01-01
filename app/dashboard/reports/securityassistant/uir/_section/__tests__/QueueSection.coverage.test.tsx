import { describe, it, expect, beforeEach, vi } from 'vitest'

// A covering SA's queue lists the covered site's UIRs (the list RPCs are SECURITY INVOKER, so RLS keeps only the dates the
// window covers) and marks them view_only; the own-scope-only surfaces (No-UIR shortfall) keep the own detachments.
const loadWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: (...a: unknown[]) => loadWindows(...a) }))
const ai = vi.hoisted(() => ({ hint: false, scopes: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: async () => ai.hint }))
vi.mock('@/lib/ai-grammar/pending', () => ({
  listUirAiPendingIds: async (scope: Record<string, unknown>) => { ai.scopes.push(scope); return { ok: true, ids: [] } },
}))

const rpcCalls = vi.hoisted(() => [] as Array<{ name: string; args: Record<string, unknown> }>)
// The viewer's own store ids in the mocked client scope; the RPC ORs store ids with detachment ids like the real one.
const scopeStores = vi.hoisted(() => ({ ids: [] as string[], dets: ['det-own'] as string[], clientDets: ['det-own', 'det-cov', 'det-x', 'det-store'] }))
// Rows answered by the chunked reads (selectAllInChunks), keyed by the table the chunk callback queries; empty unless a test sets them.
const chunkRows = vi.hoisted(() => ({ byTable: {} as Record<string, unknown[]>, lastTable: '' }))
const PENDING_ROWS = [
  { id: 'u-own', uir_ref: 'A', incident_date: '2026-11-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z', review_status: 'pending', store_id: null, detachment_id: 'det-own', guard_id: 'g1', total_count: 3 },
  { id: 'u-cov', uir_ref: 'B', incident_date: '2026-11-02T00:00:00Z', created_at: '2026-11-02T00:00:00Z', review_status: 'pending', store_id: null, detachment_id: 'det-cov', guard_id: 'g2', total_count: 3 },
  // #2170: filed at the covered site by a guard whose home store is one of the viewer's OWN stores: still view-only.
  { id: 'u-cov-ownstore', uir_ref: 'C', incident_date: '2026-11-02T00:00:00Z', created_at: '2026-11-02T00:00:00Z', review_status: 'pending', store_id: 'store-own', detachment_id: 'det-cov', guard_id: 'g3', total_count: 3 },
]
// uir_shortfall_by_guard is paged through fetchAllRows (order + range): the own call and each covered-window call answer differently.
const shortRow = (guard_id: string) => ({ guard_id, zero_days: 1, one_days: 0, last_missed_date: '2026-11-02', last_store_id: null, last_detachment_id: null, home_detachment_id: null })
// A covered call answers per its own span when a test sets `coveredByCall` (each call sees different days, like the real RPC).
const shortOverride = vi.hoisted(() => ({
  coveredByCall: null as null | ((args: Record<string, unknown>) => unknown[]),
  ownByCall: null as null | ((args: Record<string, unknown>) => unknown[]),
  byDay: null as null | ((args: Record<string, unknown>) => unknown[]),
}))
const shortfallChain = (args: Record<string, unknown>) => {
  const dets = args.p_detachment_ids as string[]
  const covered = dets.includes('det-cov')
  // The real RPC (migration 20261219100600) judges a row with a detachment by its detachment: an own store in the scope matches only detachment-less
  // rows, never a guard of that store on duty at the covered site (R2-F2), so the own call answers the own guard whatever stores it passes.
  const data = covered ? (shortOverride.coveredByCall ? shortOverride.coveredByCall(args) : [shortRow('g-cov')]) : (shortOverride.ownByCall ? shortOverride.ownByCall(args) : [shortRow('g-own')])
  const chain: any = { order: () => chain, range: () => Promise.resolve({ data, error: null }) }
  return chain
}
const thenable = (data: unknown) => ({ then: (res: (v: unknown) => void) => res({ data, count: 0, error: null }) })
// Rows answered by un-chunked reads (e.g. the employees name lookup), keyed by table; empty unless a test sets them.
const directRows = vi.hoisted(() => ({ byTable: {} as Record<string, unknown[]>, failTables: [] as string[] }))
const makeBuilder = (table: string): any => new Proxy({}, {
  get: (_t, k) => (k === 'then' ? (res: (v: unknown) => void) => res({ data: directRows.byTable[table] ?? [], count: 0, error: directRows.failTables.includes(table) ? { message: 'boom' } : null }) : () => makeBuilder(table)),
})
const builder: any = makeBuilder('')
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => { chunkRows.lastTable = t; return makeBuilder(t) },
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (name === 'uir_shortfall_by_guard') return shortfallChain(args)
      if (name === 'uir_shortfall_by_day') {
        try { return thenable(shortOverride.byDay ? shortOverride.byDay(args) : []) } catch { return { then: (res: (v: unknown) => void) => res({ data: null, error: { message: 'boom' } }) } }
      }
      if (name === 'uir_queue_section' && args.p_status === 'pending') {
        // The own-scope count call (#2171) asks with the own detachments only: 1 row matches there, 3 with the covered site.
        const withCovered = (args.p_detachment_ids as string[]).includes('det-cov')
        if (withCovered) return thenable(PENDING_ROWS)
        // Row-scope rule in the RPC: the covered row filed from an own store (a detachment-bearing row) does not match the STORE arm any more.
        return thenable([{ ...PENDING_ROWS[0], total_count: 1 }])
      }
      return thenable([])
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => builder }) }))
const sa = { userId: 'sa-1', isAdmin: false, roles: ['sa'], employeeId: 'emp-1', headClientIds: [] as string[], stores: [], storeIds: ['store-own'] as string[], detachmentIds: ['det-own'] }
vi.mock('@/lib/auth', () => ({
  requireSaOrAdminPage: async () => sa,
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canEditSection: () => true }))
vi.mock('@/lib/uir/scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/uir/scope')>()),
  resolveClientUirScopeChecked: async () => ({
    ok: true,
    scope: { clientId: 'c1', storeIds: scopeStores.ids, clientStoreIdsAll: scopeStores.ids, detachmentIds: scopeStores.dets, clientDetachmentIdsAll: scopeStores.clientDets },
  }),
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectAllInChunks: async (ids: string[], fn: (chunk: string[]) => unknown) => { fn(ids); return chunkRows.byTable[chunkRows.lastTable] ?? [] },
  selectInChunks: async () => [],
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-03', getRequestNow: () => Date.parse('2026-11-03T12:00:00+08:00') }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../UirApprovalClient', () => ({ default: () => null }))

import UirQueueSection from '../QueueSection'
import UirApprovalClient from '../../UirApprovalClient'
import { UIR_SECTIONS } from '@/lib/uir/sections'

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
const run = async (sp: URLSearchParams = new URLSearchParams()) => findClient(await UirQueueSection({ searchParams: Promise.resolve(Object.fromEntries(sp)), section: UIR_SECTIONS.mcdonalds, tabBar: null }))
const listCall = () => rpcCalls.find((c) => c.name === 'uir_queue_section')!
const shortfallCall = () => rpcCalls.find((c) => c.name === 'uir_shortfall_by_guard')

const shortfallCalls = () => rpcCalls.filter((c) => c.name === 'uir_shortfall_by_guard')

beforeEach(() => { shortOverride.coveredByCall = null; shortOverride.ownByCall = null; shortOverride.byDay = null; rpcCalls.length = 0; loadWindows.mockReset(); scopeStores.ids = []; scopeStores.dets = ['det-own']; scopeStores.clientDets = ['det-own', 'det-cov', 'det-x', 'det-store']; sa.storeIds = ['store-own']; sa.detachmentIds = ['det-own']; chunkRows.byTable = {}; directRows.byTable = {}; directRows.failTables = []; sa.headClientIds = []; ai.hint = false; ai.scopes.length = 0 })

describe('UIR queue for a covering SA', () => {
  it('lists covered-site UIRs, marked view-only, and leaves the own-scope surfaces on the own sites', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-10-30', until: '2026-11-10' },
      { detachmentId: 'det-own', from: '2026-10-30', until: '2026-11-10' },   // already own: not added twice
      { detachmentId: 'det-elsewhere', from: '2026-10-30', until: '2026-11-10' }, // another client: never added to this section
    ] })
    const client = await run()
    expect(listCall().args.p_detachment_ids).toEqual(['det-own', 'det-cov'])
    const rows = client.props.pending as Array<{ id: string; view_only: boolean }>
    expect(rows.map((r) => [r.id, r.view_only])).toEqual([['u-own', false], ['u-cov', true], ['u-cov-ownstore', true]])
    // "Select all N matching" counts what the viewer can act on: own-scope rows only (#2171); the list total keeps the covered rows
    expect(client.props.counts.pending).toBe(3)
    expect(client.props.ownCounts).toEqual({ pending: 1, for_revision: 0, rejected: 0, approved: 0 })
  })

  it('the own count agrees with "select all matching": a covered row matched only through an own store is not counted (#2171 gap)', async () => {
    scopeStores.ids = ['store-own']
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-10-30', until: '2026-11-10' }] })
    const client = await run()
    // the own-scope call's RPC total is 1 (the covered row filed from the own store no longer matches the store arm); ownScopeOfPage stays as defence in depth
    expect(client.props.ownCounts.pending).toBe(1)
    expect(client.props.counts.pending).toBe(3)
  })

  it('the No-UIR shortfall also lists covered-site guards, view-only, read only for the days each window covers', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [
      // default shortfall window is 2026-11-01..2026-11-02: this window overlaps only 11-02
      { detachmentId: 'det-cov', from: '2026-11-02', until: '2026-11-10' },
      // a site whose window opens after the shortfall period: never asked about
      { detachmentId: 'det-x', from: '2026-11-05', until: '2026-11-10' },
    ] })
    const client = await run()
    const calls = shortfallCalls().map((c) => c.args)
    // own call unchanged (own detachments only, the full window) ...
    expect(calls[0]).toMatchObject({ p_detachment_ids: ['det-own'], p_from: '2026-11-01', p_to: '2026-11-02' })
    // ... plus ONE covered call: no store arm, the covered detachment, the window clamped to the days it covers
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ p_store_ids: [], p_detachment_ids: ['det-cov'], p_from: '2026-11-02', p_to: '2026-11-02' })
    expect(client.props.shortfalls.map((s: { guard_id: string; view_only?: boolean }) => [s.guard_id, !!s.view_only])).toEqual([['g-own', false], ['g-cov', true]])
    expect(client.props.shortfallError).toBe(false)
  })

  // R3-B1: the client is a filter on the row (p_client_id), not on the covered site, so a covered detachment of ANOTHER client is read too:
  // dropping it hid the section's guards who work at a site the viewer covers that belongs to another client.
  it('R3-B1: a covered detachment of another client reaches the covered read, beside the section\'s client param', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-11-02', until: '2026-11-10' },
      { detachmentId: 'det-elsewhere', from: '2026-11-02', until: '2026-11-10' },
    ] })
    await run()
    const calls = shortfallCalls().map((c) => c.args)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ p_store_ids: [], p_detachment_ids: ['det-cov', 'det-elsewhere'], p_client_id: 'c1', p_exclude_client_ids: null })
  })

  it('R1-B1: two windows on one site in one period are read as disjoint segments and the guard\'s days are SUMMED', async () => {
    shortOverride.coveredByCall = (args) => [{ ...shortRow('g-cov'), zero_days: 1, last_missed_date: args.p_to }]
    loadWindows.mockResolvedValue({ ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-10-20', until: '2026-10-28' },
      { detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-20' },
    ] })
    const client = await run(new URLSearchParams({ from: '2026-10-25', to: '2026-11-02' }))
    const covered = shortfallCalls().map((c) => c.args).slice(1)
    // first window clamped to the period minus its final day (10-28), the second one to its first day inside the period: two disjoint reads
    expect(covered.map((a) => [a.p_from, a.p_to])).toEqual([['2026-10-25', '2026-10-27'], ['2026-11-01', '2026-11-02']])
    const g = client.props.shortfalls.find((x: { guard_id: string }) => x.guard_id === 'g-cov')
    expect(g).toMatchObject({ zero_days: 2, last_missed_date: '2026-11-02', view_only: true })
  })

  it('R1-B1: two overlapping windows on one site never read a day twice', async () => {
    shortOverride.coveredByCall = () => [{ ...shortRow('g-cov'), zero_days: 1 }]
    loadWindows.mockResolvedValue({ ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-10-20', until: '2026-11-10' },
      { detachmentId: 'det-cov', from: '2026-10-28', until: '2026-11-15' },
    ] })
    const client = await run(new URLSearchParams({ from: '2026-10-25', to: '2026-11-02' }))
    const covered = shortfallCalls().map((c) => c.args).slice(1)
    expect(covered.map((a) => [a.p_from, a.p_to])).toEqual([['2026-10-25', '2026-11-02']])
    expect(client.props.shortfalls.find((x: { guard_id: string }) => x.guard_id === 'g-cov')).toMatchObject({ zero_days: 1 })
  })

  it('R1-B3: the window\'s final day is left out of the covered read (its night-shift UIRs are hidden by RLS)', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-10-25', until: '2026-11-02' }] })
    await run(new URLSearchParams({ from: '2026-10-25', to: '2026-11-02' }))
    const covered = shortfallCalls().map((c) => c.args).slice(1)
    expect(covered.map((a) => [a.p_from, a.p_to])).toEqual([['2026-10-25', '2026-11-01']])
  })

  it('#2278 / R2-F2: the own No-UIR read passes the own STORES again (a detachment-less row at an own store stays own) and the own detachments; an own-store guard on duty at a covered site stays on the covered row', async () => {
    scopeStores.ids = ['store-own']
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' }] })
    const client = await run()
    const calls = shortfallCalls().map((c) => c.args)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ p_store_ids: ['store-own'], p_detachment_ids: ['det-own'] })
    expect(calls[1]).toMatchObject({ p_store_ids: [], p_detachment_ids: ['det-cov'] })
    // g-own (own detachment) is still counted as own; g-cov is NOT swallowed by the own row (no `seen` discard of the bounded covered row)
    expect(client.props.shortfalls.map((s: { guard_id: string; view_only?: boolean }) => [s.guard_id, !!s.view_only])).toEqual([['g-own', false], ['g-cov', true]])
  })

  it('a non-coverer\'s No-UIR shortfall is exactly the own read', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    const client = await run()
    expect(shortfallCalls()).toHaveLength(1)
    expect(client.props.shortfalls.map((s: { guard_id: string; view_only?: boolean }) => [s.guard_id, !!s.view_only])).toEqual([['g-own', false]])
  })

  it('the AI suggestions filter also reaches covered sites (covered ids passed, own scope unchanged)', async () => {
    ai.hint = true
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-10-30', until: '2026-11-10' }] })
    await UirQueueSection({ searchParams: Promise.resolve({ ai: '1' }), section: UIR_SECTIONS.mcdonalds, tabBar: null })
    expect(ai.scopes).toEqual([{ storeIds: [], detachmentIds: ['det-own', 'det-cov'], coveredDetachmentIds: ['det-cov'] }])
  })

  it('the AI suggestions filter for a non-coverer is the own scope, as before', async () => {
    ai.hint = true
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    await UirQueueSection({ searchParams: Promise.resolve({ ai: '1' }), section: UIR_SECTIONS.mcdonalds, tabBar: null })
    expect(ai.scopes).toEqual([{ storeIds: [], detachmentIds: ['det-own'] }])
  })

  it('a filtered SA\'s list scope adds the detachment of each store the SA is assigned to, not only the detachments the SA supervises (migration G judges a row by its detachment alone)', async () => {
    scopeStores.ids = ['store-a']
    scopeStores.dets = ['det-own', 'det-store']
    chunkRows.byTable = {
      sa_store_assignments: [{ sa_id: 'sa-f', store_id: 'store-a', employees: { full_name: 'SA F' } }],
      detachment_supervisors: [{ detachment_id: 'det-own', employee_id: 'sa-f', employees: { full_name: 'SA F' } }],
      stores: [{ detachment_id: 'det-store', id: 'store-a', name: 'Store A' }],
    }
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    await run(new URLSearchParams({ sa: 'sa-f' }))
    // det-store is not supervised by sa-f; it enters the scope only through the SA's assigned store
    expect(listCall().args.p_detachment_ids).toEqual(['det-own', 'det-store'])
  })

  // The dropdown's `sas` entries only hold this client's sites; narrowing the shortfall by them would drop the picked SA's sites of other clients.
  it('R3: a picked SA narrows the shortfall scope by the SA\'s assignments across ALL clients, covered sites included', async () => {
    scopeStores.ids = ['store-a']
    scopeStores.dets = ['det-own']
    sa.storeIds = ['store-own', 'store-x-client']; sa.detachmentIds = ['det-own', 'det-x-client']
    chunkRows.byTable = {
      sa_store_assignments: [{ sa_id: 'sa-f', store_id: 'store-a', employees: { full_name: 'SA F' } }],
      detachment_supervisors: [{ detachment_id: 'det-own', employee_id: 'sa-f', employees: { full_name: 'SA F' } }],
      stores: [{ detachment_id: 'det-x-client' }],
    }
    // the picked SA's own rows, unrestricted by client: a store and a detachment that sit outside this client
    directRows.byTable = { sa_store_assignments: [{ store_id: 'store-x-client' }], detachment_supervisors: [{ detachment_id: 'det-cov' }] }
    loadWindows.mockResolvedValue({ ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' },
      { detachmentId: 'det-not-picked', from: '2026-11-01', until: '2026-11-10' },
    ] })
    try {
      await run(new URLSearchParams({ sa: 'sa-f' }))
    } finally { sa.storeIds = ['store-own']; sa.detachmentIds = ['det-own'] }
    const calls = shortfallCalls().map((c) => c.args)
    // own: viewer's full stores ∩ the SA's stores; detachments the SA supervises (in the viewer's scope) plus the detachment of each of those stores
    expect(calls[0]).toMatchObject({ p_store_ids: ['store-x-client'], p_detachment_ids: ['det-x-client'] })
    // covered: only the picked SA's detachments (det-cov), not the other covered site
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ p_store_ids: [], p_detachment_ids: ['det-cov'] })
  })

  // #2845: the picked SA's covered sites were limited to detachment_supervisors rows, so a covered site the SA holds only through a store assignment
  // vanished from the list AND the shortfall the moment that SA was picked, while it showed with no SA filter.
  it('#2845: a picked SA who holds a covered site only through a store assignment keeps it in the list scope and the shortfall scope', async () => {
    scopeStores.ids = ['store-a']
    scopeStores.dets = ['det-own']
    chunkRows.byTable = {
      sa_store_assignments: [{ sa_id: 'sa-f', store_id: 'store-a', employees: { full_name: 'SA F' } }],
      detachment_supervisors: [],
      // store-a sits under det-cov (the viewer covers it; it is not one of the viewer's own detachments)
      stores: [{ detachment_id: 'det-cov', id: 'store-a', name: 'Store A' }],
    }
    directRows.byTable = { sa_store_assignments: [{ store_id: 'store-a' }], detachment_supervisors: [] }
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' }] })
    await run(new URLSearchParams({ sa: 'sa-f' }))
    expect(listCall().args.p_detachment_ids).toContain('det-cov')
    expect(shortfallCalls().some((c) => (c.args.p_detachment_ids as string[]).includes('det-cov'))).toBe(true)
  })

  // R1-B1 (#2905): the own-site list scope was built from the viewer's store list only, while the shortfall used the picked SA's full site set, so a
  // site the viewer supervises and the SA holds only through a store outside the viewer's store list showed missed shifts but no incident reports.
  it('R1-B1: an own site the picked SA holds only through a store outside the viewer\'s store list is in the list scope, agreeing with the shortfall', async () => {
    scopeStores.ids = ['store-a']
    scopeStores.dets = ['det-own']
    chunkRows.byTable = {
      sa_store_assignments: [],
      // sa-f is selectable through a supervisor row at another site of the client, with no assigned store in the viewer's list
      detachment_supervisors: [{ detachment_id: 'det-x', employee_id: 'sa-f', employees: { full_name: 'SA F' } }],
      // store-far (outside the viewer's store list) sits under det-own
      stores: [{ detachment_id: 'det-own', id: 'store-far', name: 'Store Far' }],
    }
    directRows.byTable = { sa_store_assignments: [{ store_id: 'store-far' }], detachment_supervisors: [{ detachment_id: 'det-x' }] }
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    await run(new URLSearchParams({ sa: 'sa-f' }))
    expect(listCall().args.p_detachment_ids).toEqual(['det-own'])
    expect(shortfallCalls()[0].args.p_detachment_ids).toEqual(['det-own'])
  })

  // R2-B1 (#2905): the picked SA's full-site read is one more request on the page's critical path; a failure there must not take the whole queue down.
  it('R2-B1: a failed picked-SA sites read still renders the own list (the old supervised/assigned-store scope)', async () => {
    scopeStores.ids = ['store-a']
    scopeStores.dets = ['det-own']
    chunkRows.byTable = {
      sa_store_assignments: [{ sa_id: 'sa-f', store_id: 'store-a', employees: { full_name: 'SA F' } }],
      detachment_supervisors: [{ detachment_id: 'det-own', employee_id: 'sa-f', employees: { full_name: 'SA F' } }],
    }
    directRows.failTables = ['sa_store_assignments']
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await run(new URLSearchParams({ sa: 'sa-f' }))
    expect(listCall().args.p_detachment_ids).toEqual(['det-own'])
  })

  // R2-B2 (#2905): a head SA picking THEMSELF has no picked-site set, so every covered site of the section passed the covered filter.
  it('R2-B2: a head SA picking themself does not get covered sites they hold no assignment at', async () => {
    scopeStores.ids = ['store-own', 'store-head']
    scopeStores.dets = ['det-own', 'det-head']
    chunkRows.byTable = {
      sa_store_assignments: [{ sa_id: 'emp-1', store_id: 'store-own', employees: { full_name: 'Head SA' } }],
      detachment_supervisors: [{ detachment_id: 'det-own', employee_id: 'emp-1', employees: { full_name: 'Head SA' } }],
    }
    sa.headClientIds = ['c1']
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' }] })
    await run(new URLSearchParams({ sa: 'emp-1' }))
    expect(listCall().args.p_detachment_ids).toEqual(['det-own', 'det-head'])
    // R3-B1: the No-UIR shortfall agrees with the list: the covered site they hold no assignment at is never read.
    const short = shortfallCalls().map((c) => c.args)
    // R4-S1: ...and the own-scope read still happens (the viewer's full scope comes from `sa`, not scopeStores), so the exclusion is not vacuous.
    expect(short.length).toBeGreaterThan(0)
    expect(short[0]).toMatchObject({ p_detachment_ids: ['det-own'], p_store_ids: ['store-own'] })
    expect(short.flatMap((a) => a.p_detachment_ids as string[])).not.toContain('det-cov')
  })

  it('a failed coverage read degrades to the own list', async () => {
    loadWindows.mockResolvedValue({ ok: false })
    const client = await run()
    expect(listCall().args.p_detachment_ids).toEqual(['det-own'])
    // no covered sites listed: every row is selectable, the list totals already are the own totals
    expect(client.props.ownCounts).toBeUndefined()
  })
})

// The team calendar and the day pick read the same scope as the list; the FULL-window ownership decision (own over covered) holds for both.
describe('UIR queue: team calendar and day pick (nuview / nuday)', () => {
  const byDayCalls = () => rpcCalls.filter((c) => c.name === 'uir_shortfall_by_day').map((c) => c.args)
  const cover = () => loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-11-01', until: '2026-11-10' }] })
  // Default window 2026-11-01..11-02. One guard (g1): short on day 1 at an own site, short on day 2 at a covered site.
  const g1 = () => {
    shortOverride.ownByCall = (a) => (a.p_from === '2026-11-02' && a.p_to === '2026-11-02' ? [] : [shortRow('g1')])
    shortOverride.coveredByCall = () => [shortRow('g1')]
  }

  it('no by-day read without nuview=calendar, even with a day picked', async () => {
    cover()
    const client = await run(new URLSearchParams({ nuday: '2026-11-02' }))
    expect(byDayCalls()).toHaveLength(0)
    expect(client.props.shortfallByDay).toBeNull()
  })

  it('calendar: the own by-day read has no exclusions, every covered by-day read gets the full-window own guard ids', async () => {
    cover(); g1()
    shortOverride.byDay = (a) => (a.p_detachment_ids as string[]).includes('det-cov')
      ? [{ report_date: '2026-11-02', duty_guards: 3, zero_guards: 1, one_guards: 0 }]
      : [{ report_date: '2026-11-01', duty_guards: 4, zero_guards: 1, one_guards: 1 }, { report_date: '2026-11-02', duty_guards: 4, zero_guards: 0, one_guards: 1 }]
    const client = await run(new URLSearchParams({ nuview: 'calendar' }))
    const [own, covered] = byDayCalls()
    expect(own).toMatchObject({ p_detachment_ids: ['det-own'], p_from: '2026-11-01', p_to: '2026-11-02' })
    expect(own.p_exclude_guard_ids ?? []).toEqual([])
    expect(covered).toMatchObject({ p_store_ids: [], p_detachment_ids: ['det-cov'], p_from: '2026-11-01', p_to: '2026-11-02', p_exclude_guard_ids: ['g1'] })
    expect(client.props.shortfallByDay).toEqual({ error: false, rows: [
      { report_date: '2026-11-01', duty_guards: 4, zero_guards: 1, one_guards: 1 },
      { report_date: '2026-11-02', duty_guards: 7, zero_guards: 1, one_guards: 1 },
    ] })
  })

  it('a failed by-day read shows an error state, never an empty calendar, and does not reject the page', async () => {
    cover()
    shortOverride.byDay = () => { throw new Error('boom') }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = await run(new URLSearchParams({ nuview: 'calendar' }))
    expect(client.props.shortfallByDay).toEqual({ rows: [], error: true })
    spy.mockRestore()
  })

  it('Review Focus 2: a guard short Monday at an own site and Tuesday at a covered site is not re-added from the covered Tuesday; the card list is the same with and without nuday', async () => {
    cover(); g1()
    const plain = await run(new URLSearchParams({ nuview: 'calendar' }))
    rpcCalls.length = 0
    const picked = await run(new URLSearchParams({ nuview: 'calendar', nuday: '2026-11-02' }))
    // the full-window list: g1 is own (its covered row is dropped), identical whether or not a day is picked
    expect(plain.props.shortfalls.map((s: { guard_id: string; view_only?: boolean }) => [s.guard_id, !!s.view_only])).toEqual([['g1', false]])
    expect(picked.props.shortfalls).toEqual(plain.props.shortfalls)
    expect(picked.props.shortWindow).toEqual(plain.props.shortWindow)
    // the Tuesday list: the covered Tuesday read returns g1 again, but g1 is an own guard in the full window, so it is dropped
    expect(picked.props.dayShortfalls).toEqual({ day: '2026-11-02', rows: [], error: false })
    const dayCalls = shortfallCalls().map((c) => c.args).filter((a) => a.p_from === '2026-11-02' && a.p_to === '2026-11-02')
    expect(dayCalls.map((a) => a.p_detachment_ids)).toEqual([['det-own'], ['det-cov']])
    // the calendar's covered read excluded the full-window own guards too
    expect(byDayCalls().filter((a) => (a.p_detachment_ids as string[]).includes('det-cov')).every((a) => (a.p_exclude_guard_ids as string[]).join() === 'g1')).toBe(true)
  })

  it('a covered-only guard stays on the picked day (view-only) when it has no own miss in the full window', async () => {
    cover()
    shortOverride.ownByCall = () => []
    shortOverride.coveredByCall = () => [shortRow('g-cov')]
    const client = await run(new URLSearchParams({ nuday: '2026-11-02' }))
    expect(client.props.dayShortfalls.rows.map((r: { guard_id: string; view_only?: boolean }) => [r.guard_id, !!r.view_only])).toEqual([['g-cov', true]])
  })

  it('an out-of-window or malformed nuday is ignored: no day reads, no dayShortfalls', async () => {
    cover()
    const client = await run(new URLSearchParams({ nuday: '2026-11-09' }))
    expect(client.props.dayShortfalls).toBeNull()
    expect(shortfallCalls().every((a) => !(a.args.p_from === a.args.p_to))).toBe(true)
  })
})

// #2443: the SA dropdown narrows to the picked SA's own assignments; a HEAD SA picking THEMSELF must keep the head client's sites too (the scope already holds own + head).
describe('UIR queue SA filter on the viewer themself', () => {
  const seed = () => {
    scopeStores.ids = ['store-own', 'store-head']
    scopeStores.dets = ['det-own', 'det-head']
    chunkRows.byTable = {
      sa_store_assignments: [{ sa_id: 'emp-1', store_id: 'store-own', employees: { full_name: 'Head SA' } }],
      detachment_supervisors: [{ detachment_id: 'det-own', employee_id: 'emp-1', employees: { full_name: 'Head SA' } }],
    }
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
  }

  it('a head SA picking themself lists the head client\'s detachments they do not personally supervise', async () => {
    seed()
    sa.headClientIds = ['c1']
    await run(new URLSearchParams({ sa: 'emp-1' }))
    expect(listCall().args.p_detachment_ids).toEqual(['det-own', 'det-head'])
    expect(listCall().args.p_store_ids).toEqual(['store-own', 'store-head'])
  })

  it('a non-head SA picking themself stays own-only', async () => {
    seed()
    await run(new URLSearchParams({ sa: 'emp-1' }))
    expect(listCall().args.p_detachment_ids).toEqual(['det-own'])
    expect(listCall().args.p_store_ids).toEqual(['store-own'])
  })

  it('a head SA picking a different SA stays on that SA only', async () => {
    seed()
    sa.headClientIds = ['c1']
    chunkRows.byTable.sa_store_assignments = [{ sa_id: 'emp-2', store_id: 'store-head', employees: { full_name: 'Other SA' } }]
    chunkRows.byTable.detachment_supervisors = []
    await run(new URLSearchParams({ sa: 'emp-2' }))
    expect(listCall().args.p_store_ids).toEqual(['store-head'])
    expect(listCall().args.p_detachment_ids).not.toContain('det-own')
  })

  // #2575: a head SA with no assignment of their own in the client was dropped from `sas` (zero in-client sites), so they had no "mine" option.
  it('a head SA with no own site in the client appears in the SA list and picking themself shows the head client scope', async () => {
    scopeStores.ids = ['store-head']
    scopeStores.dets = ['det-head']
    chunkRows.byTable = { sa_store_assignments: [], detachment_supervisors: [] }
    directRows.byTable = { employees: [{ id: 'emp-1', full_name: 'Head SA' }] }
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    sa.headClientIds = ['c1']
    const client = await run(new URLSearchParams({ sa: 'emp-1' }))
    expect((client.props.sas as Array<{ id: string; name: string }>).map((s) => [s.id, s.name])).toEqual([['emp-1', 'Head SA']])
    expect(listCall().args.p_store_ids).toEqual(['store-head'])
    expect(listCall().args.p_detachment_ids).toEqual(['det-head'])
  })

  it('a non-head SA with no own site is not added to the SA list', async () => {
    scopeStores.ids = ['store-head']
    scopeStores.dets = ['det-head']
    chunkRows.byTable = { sa_store_assignments: [], detachment_supervisors: [] }
    loadWindows.mockResolvedValue({ ok: true, windows: [] })
    const client = await run()
    expect(client.props.sas).toEqual([])
  })
})

// The queue's store dropdown: a report carries the post, so the pick narrows the site arrays of every read, never guard_uirs.store_id.
describe('UIR queue filtered to one site', () => {
  const uid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
  const [POST, STORE, BARE_POST, COVERED, OUTSIDE] = [1, 2, 3, 4, 5].map(uid)
  const reads = () => rpcCalls.filter((c) => /^uir_(queue_section|scope_count|shortfall_by_guard)$/.test(c.name)).map((c) => c.args)
  const arms = () => reads().map((a) => [a.p_store_ids, a.p_detachment_ids])

  beforeEach(() => {
    scopeStores.ids = [STORE]; scopeStores.dets = [POST, BARE_POST]; scopeStores.clientDets = [POST, BARE_POST, COVERED, OUTSIDE]
    sa.storeIds = [STORE]; sa.detachmentIds = [POST, BARE_POST]
    chunkRows.byTable = { stores: [{ id: STORE, name: 'Demo Store' }] }
    directRows.byTable = { stores: [{ id: STORE, detachment_id: POST }], detachments: [{ id: BARE_POST, name: 'Demo Post' }] }
    loadWindows.mockResolvedValue({ ok: true, windows: [{ detachmentId: COVERED, from: '2026-11-01', until: '2026-11-10' }] })
  })

  it('narrows the list, its counts and the shortfall to the same site, and sends no store_id filter', async () => {
    const client = await run(new URLSearchParams({ store: STORE }))
    expect(reads().length).toBeGreaterThan(5)
    // The covered post is not the picked one: its own shortfall read is not even made.
    expect(new Set(arms().map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify([[STORE], [POST]])]))
    expect(reads().every((a) => a.p_store_id === null)).toBe(true)
    expect(client.props.stores).toEqual([{ id: STORE, name: 'Demo Store' }])
  })

  it('a post without a stores row is listed by itself and named in the dropdown', async () => {
    const client = await run(new URLSearchParams({ store: BARE_POST }))
    expect(new Set(arms().map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify([[], [BARE_POST]])]))
    expect(client.props.stores).toContainEqual({ id: BARE_POST, name: 'Demo Post' })
  })

  it('a covered post can be picked: the list and the shortfall read that site only', async () => {
    await run(new URLSearchParams({ store: COVERED }))
    expect(listCall().args.p_detachment_ids).toEqual([COVERED])
    expect(shortfallCalls().map((c) => c.args.p_detachment_ids)).toEqual([[], [COVERED]])
  })

  it('a site outside the viewer\'s scope reads nothing, never the whole list, and is not named', async () => {
    directRows.byTable.detachments = [{ id: OUTSIDE, name: 'Elsewhere' }]
    const client = await run(new URLSearchParams({ store: OUTSIDE }))
    expect(new Set(arms().map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify([[], []])]))
    expect(client.props.stores).toEqual([{ id: STORE, name: 'Demo Store' }])
  })
})
