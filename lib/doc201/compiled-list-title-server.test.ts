import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ buckets: vi.fn(), chunked: vi.fn() }))
vi.mock('@/lib/store-groups/sa-buckets', () => ({ loadSaBuckets: h.buckets }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: h.chunked }))

import { loadCompiledListTitle } from './compiled-list-title-server'

type Det = { id: string; name: string | null; client_id: string }
const MCD = { id: 'c-mcd', name: 'McDonalds' }

function fakeSupabase(clients: Array<{ id: string; name: string | null }>, clientsError = false) {
  const flagFilters: unknown[] = []
  return {
    flagFilters,
    from: (table: string) => ({
      select: () => ({
        eq: (col: string, val: unknown) => {
          flagFilters.push([table, col, val])
          return Promise.resolve(clientsError ? { data: null, error: { message: 'boom' } } : { data: clients, error: null })
        },
      }),
    }),
  }
}

const dets = (rows: Det[]) => h.chunked.mockResolvedValue(rows)
const buckets = (m: Record<string, [string, string]>) =>
  h.buckets.mockResolvedValue({ buckets: new Map(Object.entries(m).map(([id, [saKey, saName]]) => [id, { saKey, saName }])), error: null })

beforeEach(() => { h.buckets.mockReset(); h.chunked.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('loadCompiledListTitle', () => {
  it('(a) chain stores of one SA group -> the Overview group label; SA keys are loaded for the chosen chain ids only', async () => {
    dets([{ id: 'a', name: 'A', client_id: MCD.id }, { id: 'b', name: 'B', client_id: MCD.id }])
    buckets({ a: ['e1', 'Marlon, Leonor'], b: ['e1', 'Marlon, Leonor'] })
    const sb = fakeSupabase([MCD])
    expect(await loadCompiledListTitle(sb, ['a', 'b'])).toBe('McDonalds · Marlon, Leonor')
    expect(sb.flagFilters).toEqual([['clients', 'gapless_store_groups', true]])
    expect(h.buckets.mock.calls[0][1]).toEqual(['a', 'b'])
  })
  it('(a) two different SA groups of the same client -> "N detachments"', async () => {
    dets([{ id: 'a', name: 'A', client_id: MCD.id }, { id: 'b', name: 'B', client_id: MCD.id }])
    buckets({ a: ['e1', 'X'], b: ['e2', 'Y'] })
    expect(await loadCompiledListTitle(fakeSupabase([MCD]), ['a', 'b'])).toBe('2 detachments')
  })
  it('(b) one store of a client without the chain flag -> its name, and no SA lookup', async () => {
    dets([{ id: 'f', name: 'Flat Store', client_id: 'c-other' }])
    expect(await loadCompiledListTitle(fakeSupabase([MCD]), ['f'])).toBe('Flat Store')
    expect(h.buckets).not.toHaveBeenCalled()
  })
  it('(b) one chain store whose SA bucket the RPC did not return stays flat -> its name', async () => {
    dets([{ id: 'a', name: 'Store A', client_id: MCD.id }])
    buckets({})
    expect(await loadCompiledListTitle(fakeSupabase([MCD]), ['a'])).toBe('Store A')
  })
  it('(c) one grouped + one flat store -> "N detachments"', async () => {
    dets([{ id: 'a', name: 'A', client_id: MCD.id }, { id: 'f', name: 'F', client_id: 'c-other' }])
    buckets({ a: ['e1', 'X'] })
    expect(await loadCompiledListTitle(fakeSupabase([MCD]), ['a', 'f'])).toBe('2 detachments')
  })
  it('(d) a failed clients read, detachments read or SA-keys read -> the count title, logged, never a throw', async () => {
    dets([{ id: 'a', name: 'A', client_id: MCD.id }])
    expect(await loadCompiledListTitle(fakeSupabase([MCD], true), ['a', 'b', 'c'])).toBe('3 detachments')
    h.chunked.mockRejectedValue(new Error('db down'))
    expect(await loadCompiledListTitle(fakeSupabase([MCD]), ['a'])).toBe('1 detachment')
    dets([{ id: 'a', name: 'A', client_id: MCD.id }])
    h.buckets.mockResolvedValue({ buckets: new Map(), error: 'rpc failed' })
    expect(await loadCompiledListTitle(fakeSupabase([MCD]), ['a', 'b'])).toBe('2 detachments')
    expect(console.error).toHaveBeenCalledWith('[doc201] loadCompiledListTitle', expect.anything())
  })
})
