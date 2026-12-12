import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadLiveAsOf } from '../live-asof'

// A fake admin client that records every call made on each query so the tests can see HOW a table is read.
function fakeAdmin(answers: { imports?: { data: unknown; error: unknown }; stores?: { data: unknown; error: unknown } }) {
  const calls: { table: string; method: string; args: unknown[] }[] = []
  const admin = {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'not', 'order', 'limit', 'range', 'maybeSingle', 'single']) {
        b[m] = (...args: unknown[]) => { calls.push({ table, method: m, args }); return b }
      }
      b.then = (resolve: (v: unknown) => void) => resolve(table === 'mcdo_stores' ? (answers.stores ?? { data: null, error: null }) : (answers.imports ?? { data: null, error: null }))
      return b
    },
  }
  return { admin: admin as never, calls }
}

afterEach(() => vi.restoreAllMocks())

describe('loadLiveAsOf: the newest manual edit', () => {
  it('reads it as ONE row, the newest edited_at among manually edited stores (no paging of the store table)', async () => {
    const { admin, calls } = fakeAdmin({ stores: { data: { edited_at: '2026-10-05T01:00:00+00:00' }, error: null } })
    const live = await loadLiveAsOf(admin)
    expect(live?.manualEdit).toEqual({ at: '2026-10-05T01:00:00+00:00' })
    const stores = calls.filter((c) => c.table === 'mcdo_stores')
    expect(stores.find((c) => c.method === 'select')?.args).toEqual(['edited_at'])
    expect(stores).toContainEqual({ table: 'mcdo_stores', method: 'eq', args: ['manually_edited', true] })
    expect(stores).toContainEqual({ table: 'mcdo_stores', method: 'order', args: ['edited_at', { ascending: false, nullsFirst: false }] })
    expect(stores).toContainEqual({ table: 'mcdo_stores', method: 'limit', args: [1] })
    expect(stores.some((c) => c.method === 'range')).toBe(false)
    // Only the hand-edit action writes edited_at, so updated_at / last_imported_at are not consulted at all
    expect(JSON.stringify(stores)).not.toContain('updated_at')
    expect(JSON.stringify(stores)).not.toContain('last_imported_at')
  })

  it('no manually edited store: no manual edit', async () => {
    const { admin } = fakeAdmin({ stores: { data: null, error: null } })
    expect((await loadLiveAsOf(admin))?.manualEdit).toBeNull()
  })

  it('a failed read is null (the caller refuses or stays silent), never "no edit"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = fakeAdmin({ stores: { data: null, error: { message: 'boom' } } })
    expect(await loadLiveAsOf(admin)).toBeNull()
  })
})
