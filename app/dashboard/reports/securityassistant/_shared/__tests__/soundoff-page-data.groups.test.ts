import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'

// No guard PII is needed here, and the real helper would build a service-role client.
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))

// A chainable, awaitable stand-in for the supabase query builder: every query resolves to
// { data: [], error: null } except the clients lookup (configurable) and load_store_groups.
function fakeSupabase(opts: { clientError?: boolean; clientMissing?: boolean; groupsError?: boolean }) {
  const tablesQueried: string[] = []
  const rpc = vi.fn(async (name: string) => {
    if (name === 'load_store_groups') {
      return opts.groupsError
        ? { data: null, error: { message: 'boom' } }
        : { data: { branches: [], names: [], relievers: [] }, error: null }
    }
    return { data: [], error: null }
  })
  const chain = (table: string): unknown => {
    const result = { data: [], error: null }
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (res: (v: unknown) => unknown) => res(result)
        if (prop === 'single' && table === 'clients') {
          return () => Promise.resolve(opts.clientError
            ? { data: null, error: { message: 'no client' } }
            : opts.clientMissing
              ? { data: null, error: null }
              : { data: { id: 'c1' }, error: null })
        }
        return () => proxy
      },
      apply() { return proxy },
    })
    return proxy
  }
  return { from: (table: string) => { tablesQueried.push(table); return chain(table) }, rpc, tablesQueried }
}

const args = (supabase: unknown, extra: Record<string, unknown> = {}) => ({
  supabase: supabase as never, clientName: 'Planet Sports', userId: 'u1', isAdmin: true, isSA: false, dateStr: '2026-10-02', ...extra,
})

describe('buildSoundoffPageData — store groups', () => {
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => { errSpy.mockRestore() })

  it('includeGroups:false never calls load_store_groups and returns no sections', async () => {
    const sb = fakeSupabase({})
    const data = await buildSoundoffPageData(args(sb, { includeGroups: false }))
    expect(sb.rpc.mock.calls.filter(([n]) => n === 'load_store_groups')).toHaveLength(0)
    expect(data.saSections).toEqual([])
    expect(data.groupsUnavailable).toBe(false)
  })

  it('loads the snapshot by default', async () => {
    const sb = fakeSupabase({})
    const data = await buildSoundoffPageData(args(sb))
    expect(sb.rpc.mock.calls.filter(([n]) => n === 'load_store_groups')).toHaveLength(1)
    expect(data.groupsUnavailable).toBe(false)
    expect(data.clientId).toBe('c1')
  })

  it('a failing load_store_groups flags groupsUnavailable and does not throw', async () => {
    const sb = fakeSupabase({ groupsError: true })
    const data = await buildSoundoffPageData(args(sb))
    expect(data.groupsUnavailable).toBe(true)
    expect(Array.isArray(data.saSections)).toBe(true)
  })

  it('a failing clients lookup flags groupsUnavailable and never calls the RPC', async () => {
    const sb = fakeSupabase({ clientError: true })
    const data = await buildSoundoffPageData(args(sb))
    expect(data.groupsUnavailable).toBe(true)
    expect(data.clientId).toBeNull()
    expect(sb.rpc.mock.calls.filter(([n]) => n === 'load_store_groups')).toHaveLength(0)
  })

  // Fix round 1, item C3: with no client id the detachments query used to run unscoped and list
  // every client's stores. It must not run at all.
  it('a failing clients lookup runs NO detachments query (no unscoped list) and returns an empty page', async () => {
    const sb = fakeSupabase({ clientError: true })
    const data = await buildSoundoffPageData(args(sb))
    expect(sb.tablesQueried).not.toContain('detachments')
    expect(data.saSections).toEqual([])
    expect(data.saGroups).toEqual([])
    expect(data.groupsUnavailable).toBe(true)
  })
  it('a clients lookup that finds no row also runs no detachments query and surfaces the notice', async () => {
    const sb = fakeSupabase({ clientMissing: true })
    const data = await buildSoundoffPageData(args(sb))
    expect(sb.tablesQueried).not.toContain('detachments')
    expect(data.clientId).toBeNull()
    expect(data.groupsUnavailable).toBe(true)
  })
  it('the stats-only caller (includeGroups:false) with no client still runs no detachments query', async () => {
    const sb = fakeSupabase({ clientError: true })
    await buildSoundoffPageData(args(sb, { includeGroups: false }))
    expect(sb.tablesQueried).not.toContain('detachments')
  })
  it('a resolved client does query detachments (guard is not over-broad)', async () => {
    const sb = fakeSupabase({})
    await buildSoundoffPageData(args(sb))
    expect(sb.tablesQueried).toContain('detachments')
  })
})

// Builder seam for the sound-off payload trim: sa.targets is what the move pill reads. A drawn group's target must be
// the SAME object as groups[].group (React Flight writes it once); an undrawn one is slimmed to the pill/move fields.
describe('buildSoundoffPageData — saSections targets', () => {
  it('a drawn target is the same object as its group ref; an undrawn target carries no members / relieverId; Ungrouped names its first store', async () => {
    const SA = '11111111-1111-4111-8111-111111111111'
    const branch = (id: string, name: string, store_group: number | null, sa_key = SA) =>
      ({ id, name, store_group, status: 'operational', sa_key, sa_name_raw: null })
    const IDOF = {
      id: 'idof-d1', detachment_id: 'd1', post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null,
      sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
      sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
      hours_per_day: 8, shift: 'day',
    }
    // Only d1 (group 1) is on the grid; d2 (group 2) exists in the snapshot alone, so group 2 is undrawn (hidden).
    const rows: Record<string, unknown[]> = {
      detachments: ([['d1', 'Store One', 1], ['e1', 'Alpha', null], ['e2', 'Mid', null], ['f2', 'Mid', null]] as const).map(([id, name, store_group]) => ({
        id, name, store_group, city: 'Iloilo', area: null, status: 'operational', ds_count: 0, ns_count: 0,
        duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
      })),
      idof_entries: [IDOF, { ...IDOF, id: 'idof-e2', detachment_id: 'e2' }, { ...IDOF, id: 'idof-f2', detachment_id: 'f2' }],
    }
    const chain = (table: string): unknown => {
      const proxy: unknown = new Proxy(function () {}, {
        get(_t, prop) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: rows[table] ?? [], error: null })
          if (prop === 'single' && table === 'clients') return () => Promise.resolve({ data: { id: 'c1' }, error: null })
          return () => proxy
        },
        apply() { return proxy },
      })
      return proxy
    }
    // SA E: the first ungrouped store by name is in sight but needs no guard. SA F: the first one is out of the viewer's sight.
    const ungrouped = [branch('e1', 'Alpha', null, 'sa-e'), branch('e2', 'Mid', null, 'sa-e'), branch('f1', 'Alpha', null, 'sa-f'), branch('f2', 'Mid', null, 'sa-f')]
    const sb = {
      from: (table: string) => chain(table),
      rpc: vi.fn(async (name: string) => name === 'load_store_groups'
        ? { data: { branches: [branch('d1', 'Store One', 1), branch('d2', 'Store Two', 2), ...ungrouped], names: [], relievers: [] }, error: null }
        : { data: [], error: null }),
    }
    const data = await buildSoundoffPageData(args(sb))
    const sa = data.saSections.find((s) => s.saKey === SA)
    expect(sa?.groups).toHaveLength(1)
    expect(sa?.targets.map((t) => t.storeGroup)).toEqual([1, 2])
    expect(sa?.targets[0]).toBe(sa?.groups[0].group)
    expect(sa?.targets[1]).not.toHaveProperty('members')
    expect(sa?.targets[1]).not.toHaveProperty('relieverId')
    expect(sa?.targets[1].memberIds).toEqual(['d2'])
    // FAILS IF the Ungrouped bar takes its reliever from a store that does not lead the SA's Ungrouped list on Manpower.
    const firstId = (key: string) => data.saSections.find((s) => s.saKey === key)?.groups[0].firstId
    expect([firstId('sa-e'), firstId('sa-f')]).toEqual(['e2', 'f1'])
  })
})
