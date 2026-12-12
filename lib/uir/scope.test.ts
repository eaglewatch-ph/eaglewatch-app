import { describe, it, expect, vi } from 'vitest'
import { applyUirClientFilter, uirClientRpcParams, resolveClientUirScopeChecked, NO_CLIENT_SENTINEL, type ClientUirScope } from './scope'

/** Minimal PostgREST-shaped query recorder. */
function q() {
  const calls: Array<[string, ...unknown[]]> = []
  const self = {
    calls,
    eq(c: string, v: string) { calls.push(['eq', c, v]); return self },
    or(c: string) { calls.push(['or', c]); return self },
  }
  return self
}

type FilterScope = Pick<ClientUirScope, 'clientId' | 'isCatchAll' | 'excludedClientIds'>
const MCDO = '11111111-1111-1111-1111-111111111111'
const PS = '22222222-2222-2222-2222-222222222222'

// The shortfall RPCs filter the row's client only when told to: a dropped arg lets another client's rows into the section.
describe('uirClientRpcParams — the client predicate of applyUirClientFilter, as RPC args', () => {
  it('single-client: the client id (the sentinel when its row is missing), no exclusion list', () => {
    expect(uirClientRpcParams({ clientId: MCDO, isCatchAll: false, excludedClientIds: [] })).toEqual({ p_client_id: MCDO, p_exclude_client_ids: null })
    expect(uirClientRpcParams({ clientId: null, isCatchAll: false, excludedClientIds: [] })).toEqual({ p_client_id: NO_CLIENT_SENTINEL, p_exclude_client_ids: null })
  })
  it('catch-all: no client id, the sectioned clients as the exclusion list', () => {
    expect(uirClientRpcParams({ clientId: null, isCatchAll: true, excludedClientIds: [MCDO, PS] })).toEqual({ p_client_id: null, p_exclude_client_ids: [MCDO, PS] })
  })
})

describe('applyUirClientFilter — single-client section', () => {
  it('uses one indexed equality on client_id', () => {
    const scope: FilterScope = { clientId: MCDO, isCatchAll: false, excludedClientIds: [] }
    expect(applyUirClientFilter(q(), scope).calls).toEqual([['eq', 'client_id', MCDO]])
  })

  it('falls back to a sentinel that matches nothing when the client row is missing', () => {
    // A missing client must yield an EMPTY section, never an unscoped one.
    const scope: FilterScope = { clientId: null, isCatchAll: false, excludedClientIds: [] }
    expect(applyUirClientFilter(q(), scope).calls).toEqual([['eq', 'client_id', NO_CLIENT_SENTINEL]])
  })
})

describe('applyUirClientFilter — catch-all section', () => {
  it('excludes the sectioned clients rather than listing the ~89 it covers', () => {
    const scope: FilterScope = { clientId: null, isCatchAll: true, excludedClientIds: [MCDO, PS] }
    expect(applyUirClientFilter(q(), scope).calls).toEqual([
      ['or', `client_id.is.null,client_id.not.in.(${MCDO},${PS})`],
    ])
  })

  it('keeps an is.null arm so unassigned UIRs stay reachable', () => {
    // `NOT IN` drops NULLs (NULL NOT IN (…) is NULL), and a UIR whose client
    // could not be derived is exactly what this section exists to surface.
    const scope: FilterScope = { clientId: null, isCatchAll: true, excludedClientIds: [MCDO] }
    const [[, expr]] = applyUirClientFilter(q(), scope).calls as [[string, string]]
    expect(expr).toContain('client_id.is.null')
  })

  it('applies no filter when nothing is excluded', () => {
    // With no sectioned clients, the catch-all legitimately covers every row —
    // and `not.in.()` would be invalid syntax.
    const scope: FilterScope = { clientId: null, isCatchAll: true, excludedClientIds: [] }
    expect(applyUirClientFilter(q(), scope).calls).toEqual([])
  })

  it('never emits an equality, which would scope it to a single client', () => {
    const scope: FilterScope = { clientId: null, isCatchAll: true, excludedClientIds: [MCDO, PS] }
    const ops = applyUirClientFilter(q(), scope).calls.map(([op]) => op)
    expect(ops).not.toContain('eq')
  })
})

// ── resolveClientUirScopeChecked ───────────────────────────────────────────────────────────────
// A fake client whose every table read is a thenable chain resolving to a per-table result; `maybeSingle`
// (the named-client lookup) resolves the same. `fail` names the table whose read answers { data: null, error }.
type Res = { data: unknown; error: unknown }
function fakeClient(tables: Record<string, Res>) {
  const chain = (res: Res): unknown => new Proxy({}, {
    get: (_t, k) => {
      if (k === 'then') return (ok: (v: Res) => void) => ok(res)
      if (k === 'maybeSingle') return () => Promise.resolve(res)
      return () => chain(res)
    },
  })
  return { from: (t: string) => chain(tables[t] ?? { data: [], error: null }) }
}
const ERR = { message: 'boom' }
const ADMIN = { isAdmin: true, storeIds: [], detachmentIds: [] }
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

describe('resolveClientUirScopeChecked', () => {
  // MUTATION: ignore `.error` on the named-clients read (treat as no rows) -> the first case goes red.
  it('catch-all: a failed named-client lookup is unavailable, never an unrestricted scope', async () => {
    quiet()
    const r = await resolveClientUirScopeChecked(fakeClient({ clients: { data: null, error: ERR } }), ADMIN, null)
    expect(r).toEqual({ ok: false })
  })

  it('single client: a failed client lookup is unavailable, not an empty client', async () => {
    quiet()
    const r = await resolveClientUirScopeChecked(fakeClient({ clients: { data: null, error: ERR } }), ADMIN, 'McDonalds')
    expect(r).toEqual({ ok: false })
  })

  it('single client: a failed detachments read is unavailable', async () => {
    quiet()
    const r = await resolveClientUirScopeChecked(fakeClient({
      clients: { data: { id: MCDO }, error: null }, detachments: { data: null, error: ERR },
    }), ADMIN, 'McDonalds')
    expect(r).toEqual({ ok: false })
  })

  it('single client: a failed stores read is unavailable', async () => {
    quiet()
    const r = await resolveClientUirScopeChecked(fakeClient({
      clients: { data: { id: MCDO }, error: null }, detachments: { data: [], error: null }, stores: { data: null, error: ERR },
    }), ADMIN, 'McDonalds')
    expect(r).toEqual({ ok: false })
  })

  it('catch-all: a failed detachments or stores read is unavailable', async () => {
    quiet()
    for (const table of ['detachments', 'stores']) {
      const r = await resolveClientUirScopeChecked(fakeClient({
        clients: { data: [{ id: MCDO }], error: null }, [table]: { data: null, error: ERR },
      }), ADMIN, null)
      expect(r).toEqual({ ok: false })
    }
  })

  it('a thrown read is unavailable too', async () => {
    quiet()
    const throwing = { from: () => { throw new Error('network') } }
    expect(await resolveClientUirScopeChecked(throwing, ADMIN, 'McDonalds')).toEqual({ ok: false })
  })

  it('a client row that does not exist (no error, no row) is ok with the empty scope', async () => {
    const r = await resolveClientUirScopeChecked(fakeClient({ clients: { data: null, error: null } }), ADMIN, 'Nobody')
    expect(r).toEqual({
      ok: true,
      scope: {
        clientId: null, isCatchAll: false, excludedClientIds: [],
        clientStoreIdsAll: [], clientDetachmentIdsAll: [], storeIds: [], detachmentIds: [],
      },
    })
  })

  it('healthy reads: a single client resolves its ids, an admin sees all of them', async () => {
    const r = await resolveClientUirScopeChecked(fakeClient({
      clients: { data: { id: MCDO }, error: null },
      detachments: { data: [{ id: 'd1' }], error: null },
      stores: { data: [{ id: 's1' }], error: null },
    }), ADMIN, 'McDonalds')
    expect(r).toEqual({
      ok: true,
      scope: {
        clientId: MCDO, isCatchAll: false, excludedClientIds: [],
        clientStoreIdsAll: ['s1'], clientDetachmentIdsAll: ['d1'], storeIds: ['s1'], detachmentIds: ['d1'],
      },
    })
  })

  it('healthy reads: a non-admin keeps only their own ids inside the client (single client and catch-all)', async () => {
    const viewer = { isAdmin: false, storeIds: ['s1', 'other'], detachmentIds: ['d2'] }
    const tables = {
      clients: { data: { id: MCDO }, error: null },
      detachments: { data: [{ id: 'd1' }], error: null },
      stores: { data: [{ id: 's1' }, { id: 's3' }], error: null },
    }
    const single = await resolveClientUirScopeChecked(fakeClient(tables), viewer, 'McDonalds')
    expect(single.ok && [single.scope.storeIds, single.scope.detachmentIds]).toEqual([['s1'], []])
    const other = await resolveClientUirScopeChecked(
      fakeClient({ ...tables, clients: { data: [{ id: MCDO }], error: null } }), viewer, null)
    expect(other.ok && other.scope.isCatchAll).toBe(true)
    expect(other.ok && other.scope.excludedClientIds).toEqual([MCDO])
    expect(other.ok && [other.scope.storeIds, other.scope.detachmentIds]).toEqual([['s1'], []])
  })
})

// #2844: the store list feeds the approval queue's picker, uir_queue_section and uir_scope_count, which admit a detachment-less UIR by store id alone.
// A store with its OWN client that merely sits under this client's detachment must therefore not be listed here (it would show up in two queues).
describe('resolveClientUirScopeChecked — a store under this client\'s detachment', () => {
  const OTHER = '33333333-3333-3333-3333-333333333333'
  const STORES = [
    { id: 's-own-client', client_id: MCDO, detachment_id: null },
    { id: 's-null-client', client_id: null, detachment_id: 'd1' },
    { id: 's-same-client', client_id: MCDO, detachment_id: 'd1' },
    { id: 's-other-client', client_id: OTHER, detachment_id: 'd1' },
  ]
  // stores reads are evaluated against STORES (eq / in filters), like PostgREST; the other tables answer fixed rows.
  const client = () => ({
    from: (t: string) => {
      const preds: Array<(r: (typeof STORES)[number]) => boolean> = []
      let cols = ['id', 'client_id', 'detachment_id']
      const chain: unknown = new Proxy({}, {
        get: (_t, k) => {
          if (k === 'maybeSingle') return () => Promise.resolve({ data: { id: MCDO }, error: null })
          if (k === 'then') {
            return (ok: (v: unknown) => void) => ok({
              // a stores read returns only the columns it selects, like PostgREST: a select('id') loses client_id
              data: t === 'stores' ? STORES.filter((r) => preds.every((p) => p(r))).map((r) => Object.fromEntries(cols.map((c) => [c, (r as Record<string, unknown>)[c]]))) : t === 'detachments' ? [{ id: 'd1' }] : [],
              error: null,
            })
          }
          if (k === 'select') return (c: string) => { cols = c.split(',').map((x) => x.trim()); return chain }
          if (k === 'eq') return (c: string, v: string) => { preds.push((r) => (r as Record<string, unknown>)[c] === v); return chain }
          if (k === 'in') return (c: string, vs: string[]) => { preds.push((r) => vs.includes((r as Record<string, unknown>)[c] as string)); return chain }
          return () => chain
        },
      })
      return chain
    },
  })

  it('keeps a NULL-client store reached through the detachment and drops one with another explicit client', async () => {
    const r = await resolveClientUirScopeChecked(client(), ADMIN, 'McDonalds')
    expect(r.ok && [...r.scope.clientStoreIdsAll].sort()).toEqual(['s-null-client', 's-own-client', 's-same-client'])
  })
})
