import { describe, it, expect, vi, beforeEach } from 'vitest'

// The map must resolve the Client Group filter exactly like the list / export / bulk: through the paged,
// error-checked client read, with a JS post-filter on client_id — and a failed read must REJECT.

const mocks = vi.hoisted(() => ({ from: vi.fn(), serverFrom: vi.fn(), pinned: vi.fn(async (): Promise<string[]> => []) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canViewSection: () => true }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: mocks.from })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: mocks.serverFrom })) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ readPinnedDetachmentIds: mocks.pinned }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))

import { loadFilteredDetachmentBase } from './map-actions'

type Tables = Record<string, { rows?: Record<string, unknown>[]; error?: { message: string }; count?: number }>
const calls: [string, string, unknown[]][] = []

function fakeDb(tables: Tables) {
  const ranges: [string, number, number][] = []
  calls.length = 0
  const query = (table: string) => {
    const t = tables[table] ?? { rows: [] }
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'not', 'order', 'in', 'eq', 'or']) b[m] = (...args: unknown[]) => { calls.push([table, m, args]); return b }
    b.range = async (from: number, to: number) => {
      ranges.push([table, from, to])
      return t.error ? { data: null, error: t.error } : { data: (t.rows ?? []).slice(from, to + 1), error: null }
    }
    // the HEAD count of terminated rows
    b.then = (res: (v: unknown) => unknown) => res({ count: t.count ?? 0, error: null })
    return b
  }
  // The sites (with their phones) are served by the server's client fake; the login's fake serves only their HEAD count.
  mocks.serverFrom.mockImplementation((table: string) => {
    if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
    return query(table)
  })
  mocks.from.mockImplementation((table: string) => {
    const b = query(table)
    if (table !== 'detachments') return b
    const select = b.select as (...args: unknown[]) => unknown
    b.select = (...args: unknown[]) => {
      if (!(args[1] as { head?: boolean } | undefined)?.head) throw new Error('unexpected read of detachments on the login client')
      return select(...args)
    }
    return b
  })
  return ranges
}

const site = (i: number, client_id: string | null) => ({ id: `d${i}`, name: `Site ${i}`, status: 'operational', client_id })
const clients = [{ id: 'c1', name: 'One', client_number: 1, client_group_id: 'g1' }, { id: 'c2', name: 'Two', client_number: 2, client_group_id: null }]
const sites = [site(1, 'c1'), site(2, 'c2'), site(3, null)]

beforeEach(() => { vi.clearAllMocks(); mocks.pinned.mockResolvedValue([]) })

describe('loadFilteredDetachmentBase Client Group filter (client_group URL param)', () => {
  it('a group uuid keeps only that group\'s sites, via the paged client read and no .in() on client_id', async () => {
    const ranges = fakeDb({ detachments: { rows: sites }, clients: { rows: clients } })
    const { filtered } = await loadFilteredDetachmentBase({ client_group: 'g1' })
    expect(filtered.map((r) => r.id)).toEqual(['d1'])
    expect(ranges.filter(([t]) => t === 'clients')).toEqual([['clients', 0, 999]])
    expect(calls.find(([t, m, a]) => t === 'detachments' && m === 'in' && a[0] === 'client_id')).toBeUndefined()
    expect(calls).toContainEqual(['clients', 'select', ['id, name, client_number, client_group_id']])
  })
  it("'none' keeps the ungrouped and company-less sites", async () => {
    fakeDb({ detachments: { rows: sites }, clients: { rows: clients } })
    const { filtered } = await loadFilteredDetachmentBase({ client_group: 'none' })
    expect(filtered.map((r) => r.id)).toEqual(['d2', 'd3'])
  })
  it('a failed clients read REJECTS (never every site for "none", never nothing for a group)', async () => {
    fakeDb({ detachments: { rows: sites }, clients: { error: { message: 'clients down' } } })
    await expect(loadFilteredDetachmentBase({ client_group: 'none' })).rejects.toThrow(/^Could not read the client list: clients down/)
    await expect(loadFilteredDetachmentBase({ client_group: 'g1' })).rejects.toThrow(/^Could not read the client list: clients down/)
  })
  it('without a group or search the clients table is not read at all', async () => {
    fakeDb({ detachments: { rows: sites }, clients: { rows: clients } })
    const { filtered } = await loadFilteredDetachmentBase({})
    expect(filtered).toHaveLength(3)
    expect(mocks.from.mock.calls.map((c) => c[0])).not.toContain('clients')
  })
})
