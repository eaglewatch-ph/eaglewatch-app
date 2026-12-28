import { describe, it, expect, beforeEach, vi } from 'vitest'

// The No-UIR shortfall read: window + scope args, every 1000-row page is read (ordered by guard_id), and a failed read
// never rejects the page (the client gets shortfallError instead of a silent empty list).
const hint = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: (k: string) => hint(k) }))
vi.mock('@/lib/ai-grammar/pending', () => ({ listUirAiPendingIds: async () => ({ ok: true, ids: [] }) }))

const h = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  orders: [] as string[],
  ranges: [] as Array<[number, number]>,
  nowMs: 0,
  access: {} as Record<string, unknown>,
  scope: {} as Record<string, unknown>,
  // Rows answered by the paged site reads (stores / detachments); an admin's shortfall scope is every row of both.
  tables: {} as Record<string, unknown[] | null>,
  shortfall: (_from: number, _to: number): { data: unknown[] | null; error: unknown } => ({ data: [], error: null }),
}))

const empty = { data: [], count: 0, error: null }
const plain: any = new Proxy({}, {
  get: (_t, k) => (k === 'then' ? (res: (v: unknown) => void) => res(empty) : () => plain),
})
function shortfallChain() {
  const chain: any = {
    order: (col: string) => { h.orders.push(col); return chain },
    range: (from: number, to: number) => { h.ranges.push([from, to]); return Promise.resolve(h.shortfall(from, to)) },
  }
  return chain
}
const rowsChain = (rows: unknown[] | null) => new Proxy({}, {
  get: (_t, k) => (k === 'range' ? () => Promise.resolve(rows === null ? { data: null, error: { message: 'boom' } } : { data: rows, error: null, status: 200 }) : () => rowsChain(rows)),
})
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => (t in h.tables ? rowsChain(h.tables[t]) : plain),
    rpc: (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ name, args })
      return name === 'uir_shortfall_by_guard' ? shortfallChain() : plain
    },
  }),
}))
// The service client answers the same rows, unrecorded: the calls asserted here are the session's (the two-client routing is asserted in QueueSection.coverage).
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => plain,
    rpc: () => { const chain: any = { order: () => chain, range: (from: number, to: number) => Promise.resolve(h.shortfall(from, to)) }; return chain },
  }),
}))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => h.access }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canEditSection: () => true }))
vi.mock('@/lib/uir/scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/uir/scope')>()),
  resolveClientUirScopeChecked: async () => ({ ok: true, scope: h.scope }),
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [], selectInChunks: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-13', getRequestNow: () => h.nowMs }))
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
const run = async (sp: Record<string, string | string[] | undefined> = {}) => findClient(await UirQueueSection({
  searchParams: Promise.resolve(sp), section: UIR_SECTIONS.mcdonalds, tabBar: null,
}))
const rows = (n: number, offset = 0) => Array.from({ length: n }, (_, i) => ({
  guard_id: `g${offset + i}`, zero_days: 1, one_days: 0, last_missed_date: '2026-11-10', last_store_id: null, last_detachment_id: null, home_detachment_id: null,
}))
const shortfallCalls = () => h.rpcCalls.filter((c) => c.name === 'uir_shortfall_by_guard')

beforeEach(() => {
  hint.mockReset(); hint.mockResolvedValue(false)
  h.rpcCalls.length = 0; h.orders.length = 0; h.ranges.length = 0
  h.access = { isAdmin: true, roles: [], stores: [], storeIds: [], detachmentIds: [] }
  h.scope = { storeIds: ['s1'], clientDetachmentIdsAll: [], clientStoreIdsAll: [], detachmentIds: ['d1'], clientId: 'c1', isCatchAll: false, excludedClientIds: [] }
  h.tables = { stores: [{ id: 's1' }, { id: 's-other' }], detachments: [{ id: 'd1' }, { id: 'd-other' }] }
  h.shortfall = () => ({ data: [], error: null })
  h.nowMs = Date.parse('2026-11-13T12:00:00+08:00') // midday Manila unless a test says otherwise
})

describe('QueueSection — No UIR shortfall read', () => {
  it('default window (this month to yesterday) with the viewer scope, the section client and the store filter, ordered by guard_id', async () => {
    const client = await run({ store: 's1' })
    expect(shortfallCalls()).toHaveLength(1)
    // An admin's scope is every store and detachment (all clients); the section's client is its own arg.
    expect(shortfallCalls()[0].args).toEqual({
      p_store_ids: ['s1', 's-other'], p_detachment_ids: ['d1', 'd-other'], p_from: '2026-11-01', p_to: '2026-11-12', p_store_id: 's1',
      p_client_id: 'c1', p_exclude_client_ids: null,
    })
    expect(h.orders).toEqual(['guard_id'])
    expect(client.props.shortWindow).toMatchObject({ from: '2026-11-01', to: '2026-11-12', isDefault: true })
    expect(client.props.shortfallError).toBe(false)
  })
  it('reads every page: 1000 + 1000 + 5 guards', async () => {
    h.shortfall = (from) => ({ data: from === 0 ? rows(1000) : from === 1000 ? rows(1000, 1000) : rows(5, 2000), error: null })
    const client = await run()
    expect(h.ranges).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
    expect(client.props.shortfalls).toHaveLength(2005)
  })
  it('a failed read does not reject the page: shortfallError, no rows', async () => {
    h.shortfall = () => ({ data: null, error: { message: 'boom' } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = await run()
    expect(client).not.toBeNull()
    expect(client.props.shortfallError).toBe(true)
    expect(client.props.shortfalls).toEqual([])
    spy.mockRestore()
  })
  it('a reversed range makes no call and flags the window invalid', async () => {
    const client = await run({ from: '2026-11-10', to: '2026-11-01' })
    expect(shortfallCalls()).toHaveLength(0)
    expect(client.props.shortWindow.invalid).toBe(true)
    expect(client.props.shortfallError).toBe(false)
  })
  it('before 08:00 Manila (server time) the window ends the day before yesterday: yesterday\'s night shift is still open', async () => {
    h.nowMs = Date.parse('2026-11-13T07:59:00+08:00')
    const client = await run()
    expect(shortfallCalls()[0].args).toMatchObject({ p_from: '2026-11-01', p_to: '2026-11-11' })
    expect(client.props.shortWindow).toMatchObject({ to: '2026-11-11', isDefault: true })
    h.rpcCalls.length = 0
    h.nowMs = Date.parse('2026-11-13T08:00:00+08:00')
    await run()
    expect(shortfallCalls()[0].args).toMatchObject({ p_to: '2026-11-12' })
  })
  it('an explicit end at or after today is clamped to yesterday', async () => {
    const client = await run({ from: '2026-11-05', to: '2026-11-13' })
    expect(shortfallCalls()[0].args).toMatchObject({ p_from: '2026-11-05', p_to: '2026-11-12' })
    expect(client.props.shortWindow.todayExcluded).toBe(true)
  })

  describe('R3: viewer-scope arrays plus a separate client filter', () => {
    const asSa = () => {
      h.access = { isAdmin: false, roles: ['sa'], userId: 'u1', employeeId: 'e1', headClientIds: [], stores: [], storeIds: ['s1', 's-other-client'], detachmentIds: ['d1', 'd-other-client'] }
    }
    // R3-F1: with section-intersected arrays ('s1' / 'd1' only) the days a guard of this client worked at the SA's detachment of another client vanish.
    it('R3-F1: a non-admin passes the viewer\'s FULL stores and detachments, another client\'s included, not the section\'s slice', async () => {
      asSa()
      await run()
      expect(shortfallCalls()[0].args).toMatchObject({ p_store_ids: ['s1', 's-other-client'], p_detachment_ids: ['d1', 'd-other-client'] })
    })
    // R3-B2: without p_client_id the RPC applies no client filter and another client's guards land in this section's card.
    it('R3-B2: a single-client section passes its client id and no exclusion list', async () => {
      await run()
      expect(shortfallCalls()[0].args).toMatchObject({ p_client_id: 'c1', p_exclude_client_ids: null })
    })
    it('R3-B2: a missing client row passes the match-nothing sentinel, never an unfiltered read', async () => {
      h.scope = { ...h.scope, clientId: null }
      await run()
      expect(shortfallCalls()[0].args).toMatchObject({ p_client_id: '00000000-0000-0000-0000-000000000000', p_exclude_client_ids: null })
    })
    it('R3-B2: the catch-all passes the sectioned clients as the exclusion list and no client id', async () => {
      h.scope = { ...h.scope, clientId: null, isCatchAll: true, excludedClientIds: ['c-mcdo', 'c-ps'] }
      await run()
      expect(shortfallCalls()[0].args).toMatchObject({ p_client_id: null, p_exclude_client_ids: ['c-mcdo', 'c-ps'] })
    })
    it('a failed all-sites read for an admin fails the shortfall (shortfallError), never an unrestricted read', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      h.tables.stores = null
      const client = await run()
      expect(shortfallCalls()).toHaveLength(0)
      expect(client.props.shortfallError).toBe(true)
      spy.mockRestore()
    })
  })
})
