import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Renewed loader probes ONE page of events for a scan and attaches only `scan: 'available' | 'none' | 'unavailable'` to the rows.
const h = vi.hoisted(() => ({
  events: [] as unknown[],
  probe: vi.fn(async (_db: unknown, evs: Array<{ id: string }>): Promise<Map<string, 'available' | 'none' | 'unavailable'>> => new Map(evs.map((e) => [e.id, 'available' as const]))),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'is', 'order']) q[m] = () => q
      q.range = async (a: number, b: number) => ({ data: h.events.slice(a, b + 1), count: h.events.length, error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async (build: () => unknown) => { build(); return h.events } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))
vi.mock('@/lib/doc201/renewal-scan', () => ({ probeRenewalScans: h.probe }))

import { loadRenewedPage } from '../queries'

const typeMap = new Map([['t-nbi', 'nbi_clearance' as const]])
const ev = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, employee_id: `emp-${id}`, document_type_id: 't-nbi', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2028-01-01',
  created_at: '2026-11-02T01:00:00Z', submission_id: null, file_path: 'must/not/leak.pdf',
  employees: { full_name: name, guard_code: `G-${id}`, status: 'active', detachments: { name: 'Det' } },
  ...over,
})

beforeEach(() => {
  h.events = []
  h.probe.mockClear()
  h.probe.mockImplementation(async (_db, evs) => new Map(evs.map((e) => [e.id, 'available' as const])))
})

describe('loadRenewedPage scan probe', () => {
  it('DB-sorted page: probes exactly the served page (one call) with each event\'s own expiry / document / submission and flags the rows', async () => {
    h.events = [ev('a', 'Ann', { submission_id: 'sub-a' }), ev('b', 'Bob', { new_expiry: '2029-05-05' })]
    h.probe.mockImplementation(async () => new Map([['a', 'available' as const], ['b', 'none' as const]]))
    const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap })
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.probe.mock.calls[0][1]).toEqual([
      { id: 'a', employeeId: 'emp-a', documentTypeId: 't-nbi', docKey: 'nbi_clearance', newExpiry: '2028-01-01', submissionId: 'sub-a' },
      { id: 'b', employeeId: 'emp-b', documentTypeId: 't-nbi', docKey: 'nbi_clearance', newExpiry: '2029-05-05', submissionId: null },
    ])
    expect(r.rows.map((x) => [x.id, x.scan])).toEqual([['a', 'available'], ['b', 'none']])
  })

  it('embedded-column sort: only the sliced page is probed, never the whole window', async () => {
    h.events = ['Eve', 'bob', 'Dan', 'amy', 'Cat'].map((n, i) => ev(`e${i}`, n))
    const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 2, typeMapArg: typeMap, sort: { key: 'guard', dir: 'asc' } })
    expect(r.rows.map((x) => x.guardName)).toEqual(['amy', 'bob'])
    expect(h.probe.mock.calls[0][1].map((e) => e.id)).toEqual(['e3', 'e1'])
    expect(r.rows.every((x) => x.scan === 'available')).toBe(true)
  })

  it('a row the probe could not answer is "unavailable", never "none"', async () => {
    h.events = [ev('a', 'Ann')]
    h.probe.mockImplementation(async () => new Map())
    const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap })
    expect(r.rows[0].scan).toBe('unavailable')
  })

  it('no storage path, document type or submission id leaves the loader in the row payload', async () => {
    h.events = [ev('a', 'Ann', { submission_id: 'sub-a' })]
    for (const sort of [undefined, { key: 'guard' as const, dir: 'asc' as const }]) {
      const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap, ...(sort ? { sort } : {}) })
      const json = JSON.stringify(r.rows)
      for (const leak of ['file_path', 'filePath', 'must/not/leak', 'documentTypeId', 'submissionId', 'sub-a', 't-nbi']) expect(json).not.toContain(leak)
      expect(r.rows[0]).toHaveProperty('scan', 'available')
    }
  })
})
