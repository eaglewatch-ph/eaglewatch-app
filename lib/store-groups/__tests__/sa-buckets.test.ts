import { describe, it, expect, vi } from 'vitest'
import { buildSaBuckets, loadSaBuckets } from '../sa-buckets'

const names = new Map([['e1', 'Ana Reyes']])

describe('buildSaBuckets — the canonical SA key on Manpower Deviation (D6)', () => {
  it('junction → raw → unassigned, straight from the SQL key', () => {
    const b = buildSaBuckets([
      { detachment_id: 'd1', sa_key: 'e1', sa_name_raw: null },
      { detachment_id: 'd2', sa_key: 'raw:dee lim', sa_name_raw: ' Dee Lim ' },
      { detachment_id: 'd3', sa_key: 'unassigned', sa_name_raw: null },
    ], names)
    expect(b.get('d1')).toEqual({ saKey: 'e1', saName: 'Ana Reyes' })
    expect(b.get('d2')).toEqual({ saKey: 'raw:dee lim', saName: 'Dee Lim' })
    expect(b.get('d3')).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })
  })
  it('raw spellings that differ only by case/space merge under the first spelling', () => {
    const b = buildSaBuckets([
      { detachment_id: 'd1', sa_key: 'raw:dee lim', sa_name_raw: 'Dee Lim' },
      { detachment_id: 'd2', sa_key: 'raw:dee lim', sa_name_raw: 'dee lim ' },
    ], names)
    expect(b.get('d2')).toEqual({ saKey: 'raw:dee lim', saName: 'Dee Lim' })
  })
  it('a junction SA whose name did not load reads "Unknown SA", never a crash', () => {
    expect(buildSaBuckets([{ detachment_id: 'd1', sa_key: 'e9', sa_name_raw: null }], names).get('d1'))
      .toEqual({ saKey: 'e9', saName: 'Unknown SA' })
  })
  it('every input store lands in exactly one bucket (hours are only relabelled, never dropped)', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ detachment_id: `d${i}`, sa_key: i % 2 ? 'e1' : 'unassigned', sa_name_raw: null }))
    expect(buildSaBuckets(rows, names).size).toBe(7)
  })
})

// A supabase fake that answers the one RPC and the employee-name read.
function fakeSupabase(rpcResult: (ids: string[]) => { data: unknown; error: { message: string } | null }) {
  const rpc = vi.fn(async (_name: string, args: { p_detachment_ids: string[] }) => rpcResult(args.p_detachment_ids))
  const employees = [{ id: 'e1', full_name: 'Ana Reyes' }, { id: 'e2', full_name: null }]
  const from = vi.fn(() => {
    let out = employees
    const q = {
      select: () => q,
      order: () => q,
      in: (_c: string, ids: string[]) => { out = employees.filter((e) => ids.includes(e.id)); return q },
      range: () => q,
      then: (res: (r: unknown) => unknown) => Promise.resolve({ data: out, error: null }).then(res),
    }
    return q
  })
  return { rpc, from }
}

describe('loadSaBuckets', () => {
  it('asks the SQL for the keys and names the junction employees', async () => {
    const s = fakeSupabase((ids) => ({
      data: ids.map((d) => ({ detachment_id: d, sa_key: d === 'd1' ? 'e1' : d === 'd2' ? 'e2' : 'unassigned', sa_name_raw: null })),
      error: null,
    }))
    const r = await loadSaBuckets(s, ['d1', 'd2', 'd3'])
    expect(r.error).toBeNull()
    expect(s.rpc).toHaveBeenCalledWith('store_group_sa_keys', { p_detachment_ids: ['d1', 'd2', 'd3'] })
    expect(r.buckets.get('d1')).toEqual({ saKey: 'e1', saName: 'Ana Reyes' })
    expect(r.buckets.get('d2')).toEqual({ saKey: 'e2', saName: 'Unknown SA' })   // employee with no full_name
    expect(r.buckets.get('d3')).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })
  })
  it('chunks big id lists so every response stays under the 1000-row cap', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `d${i}`)
    const s = fakeSupabase((chunk) => ({ data: chunk.map((d) => ({ detachment_id: d, sa_key: 'unassigned', sa_name_raw: null })), error: null }))
    const r = await loadSaBuckets(s, ids)
    expect(s.rpc).toHaveBeenCalledTimes(3)
    expect(r.buckets.size).toBe(1200)
  })
  it('an RPC error comes back as { error }, never a silent all-Unassigned', async () => {
    const s = fakeSupabase(() => ({ data: null, error: { message: 'boom' } }))
    const r = await loadSaBuckets(s, ['d1'])
    expect(r.error).toBe('boom')
    expect(r.buckets.size).toBe(0)
  })
  it('a failed employee-name read degrades to { error } instead of throwing', async () => {
    const s = fakeSupabase((ids) => ({
      data: ids.map((d) => ({ detachment_id: d, sa_key: 'e1', sa_name_raw: null })),
      error: null,
    }))
    s.from.mockImplementation((() => {
      const q: any = {
        select: () => q,
        order: () => q,
        in: () => q,
        range: () => q,
        then: (res: (r: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'names down' } }).then(res),
      }
      return q
    }) as any)
    const r = await loadSaBuckets(s, ['d1'])
    expect(r.error).toContain('names down')
    expect(r.buckets.size).toBe(0)
  })
  it('no ids → no RPC', async () => {
    const s = fakeSupabase(() => ({ data: [], error: null }))
    const r = await loadSaBuckets(s, [])
    expect(r).toEqual({ buckets: new Map(), error: null })
    expect(s.rpc).not.toHaveBeenCalled()
  })
})
