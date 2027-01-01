import { describe, it, expect, vi, beforeEach } from 'vitest'

// The CSV export must resolve its preset through the SAME paged, error-checked reads as the list (a bare select
// capped at 1,000 rows gave a short CSV; a read error gave an empty one). A failed read must REJECT so the export
// button reports a failure instead of downloading a wrong file.

const mocks = vi.hoisted(() => ({ from: vi.fn(), serverFrom: vi.fn(), pinned: vi.fn(async (): Promise<string[]> => []) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: mocks.from })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: mocks.serverFrom })) }))
vi.mock('@/lib/detachments/drift', () => ({ loadDetachmentDrift: vi.fn(async () => new Map()) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08' }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ readPinnedDetachmentIds: mocks.pinned }))

import { loadAllForExport, exportColumns } from '../export-loader'

type Tables = Record<string, { rows?: Record<string, unknown>[]; error?: { message: string } }>

/** Every filter call the loader made, per table, so a test can see which query-level filters were applied. */
const calls: [string, string, unknown[]][] = []

function fakeDb(tables: Tables) {
  const ranges: [string, number, number][] = []
  calls.length = 0
  const query = (table: string, t: Tables[string]) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'not', 'order', 'in', 'eq', 'or']) b[m] = (...args: unknown[]) => { calls.push([table, m, args]); return b }
    b.range = async (from: number, to: number) => {
      ranges.push([table, from, to])
      return t.error ? { data: null, error: t.error } : { data: (t.rows ?? []).slice(from, to + 1), error: null }
    }
    return b
  }
  // The sites and the companies' recipient lists are served by the server's client fake. The login's fake throws on
  // `detachments` and on a `clients` select naming the list, and its `clients` rows do not carry it.
  mocks.serverFrom.mockImplementation((table: string) => {
    if (table !== 'detachments' && table !== 'clients') throw new Error(`unexpected server read of ${table}`)
    return query(table, tables[table] ?? { rows: [] })
  })
  mocks.from.mockImplementation((table: string) => {
    if (table === 'detachments') throw new Error('unexpected read of detachments on the login client')
    const t = tables[table] ?? { rows: [] }
    if (table !== 'clients') return query(table, t)
    const rows = t.rows?.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'client_email_recipients')))
    const b = query(table, { ...t, rows })
    const select = b.select as (...args: unknown[]) => unknown
    b.select = (...args: unknown[]) => {
      if (String(args[0]).includes('client_email_recipients')) throw new Error('unexpected read of client_email_recipients on the login client')
      return select(...args)
    }
    return b
  })
  return ranges
}

const site = (i: number) => ({
  id: `d${i}`, detachment_id: String(i), name: `Site ${i}`, status: 'operational', area: null, city: null,
  ds_count: null, ns_count: null, client_id: null, clients: null,
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
})

beforeEach(() => { vi.clearAllMocks(); mocks.pinned.mockResolvedValue([]) })

describe('loadAllForExport presets', () => {
  it('understaffed pages the coverage snapshot (1,100 short stores -> 1,100 rows, not 1,000)', async () => {
    const sites = Array.from({ length: 1100 }, (_, i) => site(i))
    const health = sites.map((s) => ({ detachment_id: s.id, authorized: 2, on_duty: 1, health: 'amber' }))
    const ranges = fakeDb({ detachments: { rows: sites }, detachment_coverage_health: { rows: health } })
    const out = await loadAllForExport({ searchParams: { preset: 'understaffed' } })
    expect(out).toHaveLength(1100)
    expect(ranges.filter(([t]) => t === 'detachment_coverage_health')).toEqual([
      ['detachment_coverage_health', 0, 999], ['detachment_coverage_health', 1000, 1999],
    ])
  })

  it('understaffed never exports a pooled sub: the pool is counted once, at its main', async () => {
    const sites = [site(1), site(2), site(3)]
    fakeDb({
      detachments: { rows: sites },
      detachment_coverage_health: { rows: [
        { detachment_id: 'd1', authorized: 8, on_duty: 5, health: 'amber', pooled_into_detachment_id: null },  // the main, short
        { detachment_id: 'd2', authorized: 3, on_duty: 0, health: 'pooled', pooled_into_detachment_id: 'd1' }, // its sub: own numbers only
        { detachment_id: 'd3', authorized: 4, on_duty: 2, health: 'amber', pooled_into_detachment_id: 'old' }, // stale value on a non-pooled row
      ] },
    })
    const out = await loadAllForExport({ searchParams: { preset: 'understaffed' } })
    expect(out.map((r) => r.name)).toEqual(['Site 1', 'Site 3'])
  })

  it('understaffed: a coverage read error rejects instead of exporting an empty CSV', async () => {
    fakeDb({ detachments: { rows: [site(1)] }, detachment_coverage_health: { error: { message: 'connection reset' } } })
    await expect(loadAllForExport({ searchParams: { preset: 'understaffed' } })).rejects.toThrow(/^Could not read the coverage health snapshot: connection reset/)
  })

  it('no_supervisor: a supervisor read error rejects with the readable message', async () => {
    fakeDb({ detachments: { rows: [site(1)] }, detachment_supervisors: { error: { message: 'connection reset' } } })
    await expect(loadAllForExport({ searchParams: { preset: 'no_supervisor' } })).rejects.toThrow(/^Could not read the supervisor assignments/)
  })

  it('my_sites: a failed pinned-sites read rejects instead of downloading a header-only CSV', async () => {
    fakeDb({ detachments: { rows: [site(1)] } })
    mocks.pinned.mockRejectedValue(new Error('Could not read your pinned sites: connection reset'))
    await expect(loadAllForExport({ searchParams: { my_sites: '1' } })).rejects.toThrow(/^Could not read your pinned sites/)
  })

  it('q: a failed clients read (client-name expansion) rejects instead of dropping that branch', async () => {
    fakeDb({ detachments: { rows: [site(1)] }, clients: { error: { message: 'clients down' } } })
    await expect(loadAllForExport({ searchParams: { q: 'zeta' } })).rejects.toThrow(/^Could not read the client list: clients down/)
  })

  it('critically_short exports only the red-health sites (the list snapshot filter)', async () => {
    const sites = [site(1), site(2), site(3)]
    fakeDb({
      detachments: { rows: sites },
      detachment_coverage_health: { rows: [
        { detachment_id: 'd1', authorized: 4, on_duty: 1, health: 'red' },
        { detachment_id: 'd2', authorized: 4, on_duty: 3, health: 'amber' },
        { detachment_id: 'd3', authorized: 4, on_duty: 4, health: 'green' },
      ] },
    })
    const out = await loadAllForExport({ searchParams: { preset: 'critically_short' } })
    expect(out.map((r) => r.name)).toEqual(['Site 1'])
  })

  it('no_client_emails narrows the query to empty own recipients AND drops sites that inherit from their client', async () => {
    const sites = [
      { ...site(1), client_id: 'c1' }, // client has recipients -> inherits -> excluded
      { ...site(2), client_id: 'c2' }, // client has none -> kept
      { ...site(3), client_id: null },       // no client -> kept
    ]
    fakeDb({
      detachments: { rows: sites },
      clients: { rows: [
        { id: 'c1', name: 'One', client_email_recipients: ['a@example.test'] },
        { id: 'c2', name: 'Two', client_email_recipients: [] },
      ] },
    })
    const out = await loadAllForExport({ searchParams: { preset: 'no_client_emails' } })
    expect(out.map((r) => r.name)).toEqual(['Site 2', 'Site 3'])
    expect(calls).toContainEqual(['detachments', 'or', ['client_email_recipients.is.null,client_email_recipients.eq.{}']])
  })

  it('no_client_emails: a failed client-recipients read rejects instead of exporting everything', async () => {
    fakeDb({ detachments: { rows: [site(1)] }, clients: { error: { message: 'clients down' } } })
    await expect(loadAllForExport({ searchParams: { preset: 'no_client_emails' } })).rejects.toThrow(/^Could not read the client email recipients: clients down/)
  })
})

describe('loadAllForExport query-level filters (shared with the list)', () => {
  it('dar_off, area, city and company reach the query', async () => {
    fakeDb({ detachments: { rows: [site(1)] } })
    await loadAllForExport({ searchParams: { preset: 'dar_off', area: 'North', city: 'Pasig', company: 'c9' } })
    expect(calls).toEqual(expect.arrayContaining([
      ['detachments', 'eq', ['is_dar_enabled', false]],
      ['detachments', 'eq', ['area', 'North']],
      ['detachments', 'eq', ['city', 'Pasig']],
      ['detachments', 'eq', ['client_id', 'c9']],
    ]))
  })

  it('a q token also matches the client name', async () => {
    fakeDb({ detachments: { rows: [site(1)] }, clients: { rows: [{ id: 'c1', name: 'Zeta Corp' }] } })
    await loadAllForExport({ searchParams: { q: 'zeta' } })
    expect(calls).toContainEqual(['detachments', 'or', ['name.ilike.%zeta%,city.ilike.%zeta%,client_id.in.(c1)']])
  })
})

describe('loadAllForExport Client Group filter (client_group URL param)', () => {
  const sites = [
    { ...site(1), client_id: 'c1' }, // group g1
    { ...site(2), client_id: 'c2' }, // no group
    { ...site(3), client_id: null }, // no company
  ]
  const clients = [{ id: 'c1', name: 'One', client_group_id: 'g1' }, { id: 'c2', name: 'Two', client_group_id: null }]

  it('exports only the sites of that group (without it the whitelist would drop the param)', async () => {
    fakeDb({ detachments: { rows: sites }, clients: { rows: clients } })
    const out = await loadAllForExport({ searchParams: { client_group: 'g1' } })
    expect(out.map((r) => r.name)).toEqual(['Site 1'])
    expect(calls.find(([t, m, a]) => t === 'detachments' && m === 'in' && a[0] === 'client_id')).toBeUndefined()
  })
  it("'none' exports the ungrouped sites", async () => {
    fakeDb({ detachments: { rows: sites }, clients: { rows: clients } })
    const out = await loadAllForExport({ searchParams: { client_group: 'none' } })
    expect(out.map((r) => r.name)).toEqual(['Site 2', 'Site 3'])
  })
  it('a failed clients read rejects instead of exporting the unfiltered list', async () => {
    fakeDb({ detachments: { rows: sites }, clients: { error: { message: 'clients down' } } })
    await expect(loadAllForExport({ searchParams: { client_group: 'g1' } })).rejects.toThrow(/^Could not read the client list: clients down/)
  })
})

describe('loadAllForExport my_sites', () => {
  it('restricts the query to the caller\'s pinned sites', async () => {
    mocks.pinned.mockResolvedValue(['d1', 'd2'])
    fakeDb({ detachments: { rows: [site(1), site(2)] } })
    const out = await loadAllForExport({ searchParams: { my_sites: '1' } })
    expect(calls).toContainEqual(['detachments', 'in', ['id', ['d1', 'd2']]])
    expect(out).toHaveLength(2)
  })

  it('with no pins exports nothing and never reads detachments', async () => {
    mocks.pinned.mockResolvedValue([])
    fakeDb({ detachments: { rows: [site(1)] } })
    const out = await loadAllForExport({ searchParams: { my_sites: '1' } })
    expect(out).toEqual([])
    expect(mocks.from).not.toHaveBeenCalledWith('detachments')
    expect(mocks.serverFrom).not.toHaveBeenCalledWith('detachments')
  })

  it('without the flag the pins are not consulted', async () => {
    fakeDb({ detachments: { rows: [site(1)] } })
    await loadAllForExport({ searchParams: {} })
    expect(mocks.pinned).not.toHaveBeenCalled()
  })
})

describe('loadAllForExport Client ID and Group columns', () => {
  it('the header order is ...,Client,Client ID,Group,Phone,...', () => {
    expect(exportColumns.map((c) => c.label)).toEqual([
      'Detachment ID', 'Name', 'Status', 'Area', 'City', 'Client', 'Client ID', 'Group', 'Phone', 'Detachment Commander', 'Commander Contact', 'DS Count', 'NS Count', 'Drift',
    ])
  })

  it('maps the company Client ID and group name, and leaves both blank when it has neither', async () => {
    const withBoth = { ...site(1), client_id: 'c1', clients: { id: 'c1', name: 'Omega Healthcare', client_number: 53, client_groups: { id: 'g1', name: 'Omega Group' } } }
    const without = { ...site(2), client_id: 'c2', clients: { id: 'c2', name: 'Plain Co', client_number: null, client_groups: null } }
    fakeDb({ detachments: { rows: [withBoth, without, site(3)] } })
    const out = await loadAllForExport({ searchParams: {} })
    expect(out.map((r) => [r.client, r.client_number, r.client_group])).toEqual([
      ['Omega Healthcare', '53', 'Omega Group'],
      ['Plain Co', '', ''],
      ['', '', ''],
    ])
  })

  it('the row select embeds the Client ID and group', async () => {
    fakeDb({ detachments: { rows: [site(1)] } })
    await loadAllForExport({ searchParams: {} })
    const selects = calls.filter(([t, m]) => t === 'detachments' && m === 'select').map(([, , a]) => String(a[0]))
    expect(selects.some((x) => x.includes('clients(id, name, client_number, client_groups(id, name))'))).toBe(true)
  })
})
