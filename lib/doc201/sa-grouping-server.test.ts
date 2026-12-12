import { beforeEach, describe, expect, it, vi } from 'vitest'

const sa = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock('@/lib/store-groups/sa-buckets', () => ({ loadSaBuckets: sa.load }))

import { buildChainSaGroups, loadChainSaGroups } from './sa-grouping-server'

type Client = { id: string; name: string | null }
type Det = { id: string; client_id: string }

/** Just enough of supabase-js: clients (filtered by the flag), detachments (per client, paged by fetchAllRows). */
function fakeSupabase(opts: { clients: Client[]; dets: Det[]; clientsError?: boolean }) {
  const calls: Array<{ table: string; eq: Array<[string, unknown]> }> = []
  return {
    calls,
    from(table: string) {
      const rec = { table, eq: [] as Array<[string, unknown]> }
      calls.push(rec)
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          rec.eq.push([col, val])
          if (table === 'clients') {
            return Promise.resolve(opts.clientsError ? { data: null, error: { message: 'boom' } } : { data: opts.clients, error: null })
          }
          return b
        },
        order: () => b,
        range: (from: number, to: number) => {
          const cid = rec.eq.find(([c]) => c === 'client_id')?.[1]
          const rows = opts.dets.filter((d) => d.client_id === cid).slice(from, to + 1)
          return Promise.resolve({ data: rows, error: null, status: 200 })
        },
      }
      return b
    },
  }
}

beforeEach(() => { sa.load.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('buildChainSaGroups', () => {
  it('keys a group by (client, SA key) and labels it "<client> · <SA label>"', () => {
    const groups = buildChainSaGroups(
      [{ id: 'd1', client_id: 'c1' }, { id: 'd2', client_id: 'c1' }, { id: 'd3', client_id: 'c2' }],
      new Map([['c1', 'McDonalds'], ['c2', 'Planet Sports']]),
      new Map([['d1', { saKey: 'e1', saName: 'Dee Lim' }], ['d2', { saKey: 'e1', saName: 'Dee Lim' }], ['d3', { saKey: 'unassigned', saName: 'Unassigned' }]]),
    )
    expect(groups.d1).toEqual({ key: 'sa:c1:e1', label: 'McDonalds · Dee Lim' })
    expect(groups.d2).toEqual(groups.d1)
    expect(groups.d3).toEqual({ key: 'sa:c2:unassigned', label: 'Planet Sports · Unassigned' })
  })

  it('the same SA under two clients is two groups; a detachment the SA RPC did not return stays flat', () => {
    const groups = buildChainSaGroups(
      [{ id: 'a', client_id: 'c1' }, { id: 'b', client_id: 'c2' }, { id: 'gone', client_id: 'c1' }],
      new Map([['c1', 'McDonalds'], ['c2', 'Planet Sports']]),
      new Map([['a', { saKey: 'e1', saName: 'Dee' }], ['b', { saKey: 'e1', saName: 'Dee' }]]),
    )
    expect(groups.a).toBeDefined()
    expect(groups.b).toBeDefined()
    expect(groups.a?.key).not.toBe(groups.b?.key)
    expect(groups.gone).toBeUndefined()
  })
})

describe('loadChainSaGroups', () => {
  it('keys on the gapless_store_groups flag (never a client name), asks the SA helper for the chain stores only, and returns plain data', async () => {
    const supabase = fakeSupabase({
      clients: [{ id: 'c1', name: 'McDonalds' }, { id: 'c2', name: 'Planet Sports' }],
      dets: [{ id: 'd1', client_id: 'c1' }, { id: 'd2', client_id: 'c2' }],
    })
    sa.load.mockResolvedValue({
      buckets: new Map([['d1', { saKey: 'e1', saName: 'Dee' }], ['d2', { saKey: 'raw:x', saName: 'Xan' }]]), error: null,
    })
    const out = await loadChainSaGroups(supabase)
    expect(supabase.calls[0]).toEqual({ table: 'clients', eq: [['gapless_store_groups', true]] })
    expect(sa.load).toHaveBeenCalledWith(supabase, ['d1', 'd2'])
    expect(out).toEqual({
      error: false,
      groups: { d1: { key: 'sa:c1:e1', label: 'McDonalds · Dee' }, d2: { key: 'sa:c2:raw:x', label: 'Planet Sports · Xan' } },
    })
    expect(JSON.parse(JSON.stringify(out))).toEqual(out) // survives the RSC boundary
  })

  it('no chain client = nothing to group and no SA call', async () => {
    const out = await loadChainSaGroups(fakeSupabase({ clients: [], dets: [] }))
    expect(out).toEqual({ groups: {}, error: false })
    expect(sa.load).not.toHaveBeenCalled()
  })

  it('a loadSaBuckets error = the flat list with error: true', async () => {
    sa.load.mockResolvedValue({ buckets: new Map(), error: 'rpc failed' })
    const out = await loadChainSaGroups(fakeSupabase({ clients: [{ id: 'c1', name: 'McDonalds' }], dets: [{ id: 'd1', client_id: 'c1' }] }))
    expect(out).toEqual({ groups: {}, error: true })
  })

  it('a failed clients read = error: true, never a crash', async () => {
    const out = await loadChainSaGroups(fakeSupabase({ clients: [], dets: [], clientsError: true }))
    expect(out).toEqual({ groups: {}, error: true })
  })
})
