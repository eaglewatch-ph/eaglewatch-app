// #2171: "Select all N matching" ids are the viewer's OWN-scope rows only. The section RPC (SECURITY INVOKER) returns every row the
// store/detachment arrays match, and a UIR at a covered detachment filed from one of the viewer's own stores matches the STORE array
// although the viewer can only read it through a coverage window: it is dropped from the id list and from the total.
import { describe, it, expect, beforeEach, vi } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
// Per-table rows for the chunked reads a saId filter makes (sa_store_assignments, detachment_supervisors, stores); the chunked helper is faked so no PostgREST paging is needed.
const tables = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]>, failing: [] as string[] }))
const query = (table: string) => {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'or', 'order']) q[m] = () => q
  q.range = () => Promise.resolve({ data: tables.rows[table] ?? [], error: null })   // fetchAllRows (loadPickedSaSites) pages with order + range
  q.then = (res: (v: { data: unknown[]; error: unknown }) => unknown) => res({ data: tables.rows[table] ?? [], error: tables.failing.includes(table) ? { message: 'boom' } : null })
  return q
}
vi.mock('@/lib/supabase/chunked-in', async (orig) => ({
  ...(await orig<typeof import('@/lib/supabase/chunked-in')>()),
  selectAllInChunks: async (ids: string[], build: (c: string[]) => PromiseLike<{ data: unknown[] }>) => (ids.length === 0 ? [] : ((await build(ids)).data ?? [])),
}))

const scopeClient = vi.hoisted(() => ({ id: 'c1' as string | null, stores: null as string[] | null, dets: null as string[] | null }))
const sa = { userId: 'u-sa', isAdmin: false, roles: ['sa'], employeeId: 'sa-1', headClientIds: [] as string[], storeIds: ['store-own'], detachmentIds: ['det-own'] }
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => sa, assertSaUirAccess: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: async () => ({ ok: true }), requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: (...a: unknown[]) => rpc(...a), from: (t: string) => query(t) }) }))
vi.mock('@/lib/uir/scope', () => ({
  resolveClientUirScopeChecked: async () => ({
    ok: true, scope: { clientId: scopeClient.id, clientStoreIdsAll: ['store-own', 'store-head'], clientDetachmentIdsAll: ['det-own', 'det-head'], storeIds: scopeClient.stores ?? ['store-own', 'store-head'], detachmentIds: scopeClient.dets ?? ['det-own', 'det-head'] },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => {}) }))

import { getUirSectionIds } from '../actions'

const r = (id: string, store_id: string | null, detachment_id: string | null, total_count: number) => ({ id, store_id, detachment_id, total_count })

beforeEach(() => {
  rpc.mockReset(); tables.rows = {}; tables.failing = []; sa.headClientIds = []; sa.employeeId = 'sa-1'; scopeClient.id = 'c1'
  scopeClient.stores = null; scopeClient.dets = null; sa.storeIds = ['store-own']; sa.detachmentIds = ['det-own']
})

describe('getUirSectionIds (select all matching)', () => {
  it('drops a covered-detachment row that matched only through an own store, and its share of the total', async () => {
    rpc.mockResolvedValue({
      data: [r('a', null, 'det-own', 3), r('b', 'store-own', null, 3), r('c', 'store-own', 'det-covered', 3)],
      error: null,
    })
    const out = await getUirSectionIds('pending', {}, 'mcdonalds')
    expect(out).toEqual({ ids: ['a', 'b'], capped: false, total: 2 })
  })

  it('an all-own page is unchanged', async () => {
    rpc.mockResolvedValue({ data: [r('a', null, 'det-own', 1)], error: null })
    expect(await getUirSectionIds('pending', {}, 'mcdonalds')).toEqual({ ids: ['a'], capped: false, total: 1 })
  })
})

// A filtered SA who is ASSIGNED to a store but does not supervise that store's detachment: migration G judges a row that carries a detachment by the
// detachment alone, so the detachment of the assigned store must be in the p_detachment_ids the RPC receives, or that SA's rows drop out of the list.
describe('getUirSectionIds with an SA selected in the filter', () => {
  it('sends the assigned store\'s detachment (not supervised by the SA) and keeps the row', async () => {
    tables.rows = {
      sa_store_assignments: [{ store_id: 'store-own' }],
      detachment_supervisors: [],                                  // the SA supervises nothing
      stores: [{ detachment_id: 'det-own' }, { detachment_id: null }],
    }
    rpc.mockResolvedValue({ data: [r('a', 'store-own', 'det-own', 1)], error: null })
    const out = await getUirSectionIds('pending', { saId: 'sa-1' }, 'mcdonalds')
    expect(rpc).toHaveBeenCalledWith('uir_queue_section', expect.objectContaining({ p_store_ids: ['store-own'], p_detachment_ids: ['det-own'] }))
    expect(out).toEqual({ ids: ['a'], capped: false, total: 1 })
  })

  it('merges the supervised detachments with the assigned stores\' detachments, once each, and never a detachment outside the viewer\'s scope', async () => {
    tables.rows = {
      sa_store_assignments: [{ store_id: 'store-own' }],
      detachment_supervisors: [{ detachment_id: 'det-own' }],
      stores: [{ detachment_id: 'det-own' }, { detachment_id: 'det-elsewhere' }],
    }
    rpc.mockResolvedValue({ data: [], error: null })
    await getUirSectionIds('pending', { saId: 'sa-1' }, 'mcdonalds')
    expect(rpc).toHaveBeenCalledWith('uir_queue_section', expect.objectContaining({ p_detachment_ids: ['det-own'] }))
  })
})

// #2443: a HEAD SA who picks THEMSELF still sees the head client's sites, not only their own assignments (lib/auth.ts folds own + head into the scope).
describe('getUirSectionIds when a head SA picks themself', () => {
  const ownOnly = () => {
    tables.rows = {
      sa_store_assignments: [{ store_id: 'store-own' }],
      detachment_supervisors: [{ detachment_id: 'det-own' }],
      stores: [{ detachment_id: 'det-own' }],
    }
    rpc.mockResolvedValue({ data: [], error: null })
  }

  it('keeps the head client\'s stores and detachments the SA does not personally supervise', async () => {
    sa.headClientIds = ['c1']
    ownOnly()
    await getUirSectionIds('pending', { saId: 'sa-1' }, 'mcdonalds')
    expect(rpc).toHaveBeenCalledWith('uir_queue_section', expect.objectContaining({
      p_store_ids: ['store-own', 'store-head'], p_detachment_ids: ['det-own', 'det-head'],
    }))
  })

  it('stays own-only for a non-head SA picking themself', async () => {
    ownOnly()
    await getUirSectionIds('pending', { saId: 'sa-1' }, 'mcdonalds')
    expect(rpc).toHaveBeenCalledWith('uir_queue_section', expect.objectContaining({ p_store_ids: ['store-own'], p_detachment_ids: ['det-own'] }))
  })

  it('stays own-only when the head SA picks a different SA', async () => {
    sa.headClientIds = ['c1']
    ownOnly()
    await getUirSectionIds('pending', { saId: 'sa-2' }, 'mcdonalds')
    expect(rpc).toHaveBeenLastCalledWith('uir_queue_section', expect.objectContaining({ p_store_ids: ['store-own'], p_detachment_ids: ['det-own'] }))
  })

  // R1-B1: the Other Clients section resolves with clientId null, yet its scope still holds the head client's sites the viewer reaches.
  it('keeps the headed sites in a section whose scope has no client id (Other Clients)', async () => {
    sa.headClientIds = ['c1']
    scopeClient.id = null
    ownOnly()
    await getUirSectionIds('pending', { saId: 'sa-1' }, 'mcdonalds')
    expect(rpc).toHaveBeenCalledWith('uir_queue_section', expect.objectContaining({
      p_store_ids: ['store-own', 'store-head'], p_detachment_ids: ['det-own', 'det-head'],
    }))
  })
})

// A guard's report carries the POST (detachment_id), not a `stores` row: matched on store_id alone, any store picked in the queue listed nothing.
describe('getUirSectionIds with a store picked in the filter', () => {
  const uid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
  const [POST, STORE, SECOND_POST, OTHER_POST, OTHER_STORE] = [1, 2, 3, 4, 5].map(uid)
  const REPORTS = [POST, SECOND_POST, OTHER_POST].map((detachment_id) => ({ id: `at-${detachment_id}`, store_id: null as string | null, detachment_id }))

  beforeEach(() => {
    scopeClient.stores = [STORE]; scopeClient.dets = [POST, SECOND_POST]
    sa.storeIds = [STORE]; sa.detachmentIds = [POST, SECOND_POST]
    tables.rows = { stores: [{ id: STORE, detachment_id: POST }, { id: OTHER_STORE, detachment_id: OTHER_POST }] }
    // uir_queue_section's own predicate: the row-scope rule, then p_store_id on guard_uirs.store_id.
    rpc.mockImplementation(async (_name: string, a: { p_store_ids: string[]; p_detachment_ids: string[]; p_store_id: string | null }) => {
      const rows = REPORTS.filter((u) => (a.p_detachment_ids.includes(u.detachment_id) || (!u.detachment_id && a.p_store_ids.includes(u.store_id!)))
        && (!a.p_store_id || u.store_id === a.p_store_id))
      return { data: rows.map((u) => ({ ...u, total_count: rows.length })), error: null }
    })
  })

  it.each([['the post id', POST], ['the stores id', STORE]])('finds a report that has only the post, picked by %s', async (_kind, storeId) => {
    expect(await getUirSectionIds('pending', { storeId }, 'mcdonalds')).toEqual({ ids: [`at-${POST}`], capped: false, total: 1 })
  })

  it.each([['a post', OTHER_POST], ['a stores row', OTHER_STORE], ['a malformed id', 'nonsense']])('selects nothing for %s outside the viewer\'s scope', async (_kind, storeId) => {
    expect(await getUirSectionIds('pending', { storeId }, 'mcdonalds')).toEqual({ ids: [], capped: false, total: 0 })
  })

  it('selects nothing, with an error, when the picked site cannot be read', async () => {
    tables.failing = ['stores']
    const out = await getUirSectionIds('pending', { storeId: POST }, 'mcdonalds')
    expect(out).toMatchObject({ ids: [], total: 0, error: 'Could not load the full match list.' })
  })
})
