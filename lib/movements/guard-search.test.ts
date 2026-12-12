import { describe, it, expect, vi, beforeEach } from 'vitest'
import { applyGuardSearch, resolveGuardSearch, type GuardSearch } from './guard-search'

// A tiny stub that records every `.or()` argument the way a PostgREST builder
// would receive it, and returns itself so chaining works. Lets us assert the
// exact filter strings the helper produces without a live Supabase client.
function makeQueryStub() {
  const calls: string[] = []
  const stub: any = {
    calls,
    or(expr: string) {
      calls.push(expr)
      return stub
    },
  }
  return stub
}

describe('applyGuardSearch', () => {
  it('adds no filter when there are no tokens', () => {
    const q = makeQueryStub()
    const search: GuardSearch = { tokens: [], codeIds: [] }
    applyGuardSearch(q, search)
    expect(q.calls).toEqual([])
  })

  it('name-only .or() when a token has no matching guard codes', () => {
    const q = makeQueryStub()
    const search: GuardSearch = { tokens: ['cruz'], codeIds: [[]] }
    applyGuardSearch(q, search)
    expect(q.calls).toEqual(['guard_full_name.ilike.%cruz%'])
  })

  it('name-OR-code .or() embedding the resolved id list when codes matched', () => {
    const q = makeQueryStub()
    const search: GuardSearch = { tokens: ['123'], codeIds: [['a1', 'b2']] }
    applyGuardSearch(q, search)
    expect(q.calls).toEqual(['guard_full_name.ilike.%123%,guard_id.in.(a1,b2)'])
  })

  it('emits one AND-ed .or() per token (each must hit name OR code)', () => {
    const q = makeQueryStub()
    const search: GuardSearch = { tokens: ['dela', '007'], codeIds: [[], ['x9']] }
    applyGuardSearch(q, search)
    expect(q.calls).toEqual([
      'guard_full_name.ilike.%dela%',
      'guard_full_name.ilike.%007%,guard_id.in.(x9)',
    ])
  })

  it('returns the chained builder so callers can keep composing', () => {
    const q = makeQueryStub()
    const out = applyGuardSearch(q, { tokens: ['a'], codeIds: [[]] })
    expect(out).toBe(q)
  })
})

// resolveGuardSearch FAILS CLOSED (store-shifts follow-ups 3, Task 5): a code
// lookup that returns an error — including a lost network reply, which
// supabase-js resolves as `{ error, status: 0 }` — must throw, never become an
// empty id list (which would silently narrow / change what a search matches).
describe('resolveGuardSearch', () => {
  function fakeSupabase(replies: Array<{ data: unknown; error: unknown; status?: number }>) {
    const lookedUp: string[] = []
    let n = 0
    return {
      lookedUp,
      from: (table: string) => {
        const b: any = {}
        b.select = () => b
        b.ilike = (_col: string, pat: string) => { lookedUp.push(`${table}:${pat}`); return b }
        b.limit = async () => replies[n++] ?? { data: [], error: null }
        return b
      },
    }
  }

  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('resolves per-token code ids on success (unchanged behaviour)', async () => {
    const sb = fakeSupabase([{ data: [{ id: 'e1' }, { id: 'e2' }], error: null }, { data: [], error: null }])
    const out = await resolveGuardSearch(sb, 'cruz 007')
    expect(out).toEqual({ tokens: ['cruz', '007'], codeIds: [['e1', 'e2'], []] })
  })

  it('no query → no tokens, no lookups', async () => {
    const sb = fakeSupabase([])
    expect(await resolveGuardSearch(sb, '')).toEqual({ tokens: [], codeIds: [] })
    expect(sb.lookedUp).toEqual([])
  })

  it('a lookup error rejects with "Guard search failed" (not an empty id list)', async () => {
    const sb = fakeSupabase([{ data: null, error: { message: 'boom', code: '57014' } }])
    await expect(resolveGuardSearch(sb, '007')).rejects.toThrow('Guard search failed')
  })

  it('a lost network reply ({ error, status: 0 }) rejects too', async () => {
    const sb = fakeSupabase([{ data: null, error: { message: 'fetch failed' }, status: 0 }])
    await expect(resolveGuardSearch(sb, '007')).rejects.toThrow('Guard search failed')
  })

  it('ANY token failing rejects, even when the others succeeded', async () => {
    const sb = fakeSupabase([
      { data: [{ id: 'e1' }], error: null },
      { data: null, error: { message: 'boom' } },
    ])
    await expect(resolveGuardSearch(sb, 'cruz 007')).rejects.toThrow('Guard search failed')
  })
})
