import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Suspense } from 'react'

// Behavioural wiring of the detachments list page: DetachmentsContent must read through the three PAGED loaders
// (a bare capped select silently truncates at 1,000 rows) and must let a preset read failure surface — never
// swallow it into an empty list. The loaders are mocked so the assertion is on HOW the page calls them.

const mocks = vi.hoisted(() => {
  const from = vi.fn()
  return {
    from, db: { from }, serverDb: { server: true }, clientsError: null as { message: string } | null, clientRanges: [] as [number, number][],
    tableRows: {} as Record<string, unknown[]>,
    loadRows: vi.fn(), loadIdof: vi.fn(), loadFacets: vi.fn(),
    resolvePreset: vi.fn(),
    loadGrouping: vi.fn(), canEditClients: true, canViewClients: true,
  }
})

// loadClientListForSearch stays REAL: the clients-list tests below assert it is read through the paged reader.
vi.mock('../list-loader', async (orig) => ({
  ...(await orig<object>()),
  loadFilteredDetachmentRows: mocks.loadRows,
  loadIdofDetachmentIds: mocks.loadIdof,
  loadFacetRows: mocks.loadFacets,
}))
vi.mock('@/lib/detachments/apply-filters', async (orig) => ({ ...(await orig<object>()), resolveAndApplyPreset: mocks.resolvePreset }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => mocks.db) }))
// A different object from the login's client: the list rows and the preset step are given this one.
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => mocks.serverDb) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({})), canEditSection: () => mocks.canEditClients,
  canViewSection: (_access: unknown, section: string) => section !== 'clients' || mocks.canViewClients,
}))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ readPinnedDetachmentIds: vi.fn(async () => []) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08' }))
vi.mock('@/lib/detachments/drift', () => ({ loadDetachmentDrift: vi.fn(async () => new Map()), driftingIdSet: () => new Set() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/queue-views/page-defaults', () => ({ resolvePageDefaultRedirect: vi.fn(async () => null) }))
vi.mock('@/lib/detachments/grouping-suggestions', () => ({ loadGroupingSuggestions: mocks.loadGrouping }))
vi.mock('../DetachmentsClient', () => ({ default: () => null }))
vi.mock('../SuggestedGroupingsCard', () => ({ default: () => null }))

import DetachmentsContent from '../DetachmentsContent'
import DetachmentsPage from '../page'
import { DetachmentsListSkeleton } from '../DetachmentsListSkeleton'

/** A chain that resolves to an empty result wherever the page awaits it (clients list, grand-total count). */
function emptyChain(table?: string) {
  const q: Record<string, unknown> = {}
  q.select = () => q
  q.order = () => q
  // the DC / supervisor lookups for the visible rows (selectAllInChunks)
  q.in = () => q
  q.eq = () => q
  q.neq = () => q
  q.range = async (from: number, to: number) => {
    if (table === 'clients') mocks.clientRanges.push([from, to])
    return table === 'clients' && mocks.clientsError ? { data: null, error: mocks.clientsError } : { data: (table && mocks.tableRows[table]) || [], error: null }
  }
  q.then = (res: (v: unknown) => unknown) => res({ data: [], count: 0, error: null })
  return q
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.clientsError = null
  mocks.canEditClients = true
  mocks.canViewClients = true
  mocks.loadGrouping.mockResolvedValue({ pairs: [], dismissed: [] })
  mocks.clientRanges = []
  mocks.tableRows = {}
  mocks.from.mockImplementation((t: string) => emptyChain(t))
  mocks.loadRows.mockResolvedValue([])
  mocks.loadIdof.mockResolvedValue(new Set())
  mocks.loadFacets.mockResolvedValue([])
  mocks.resolvePreset.mockImplementation(async (_db: unknown, rows: unknown[]) => rows)
})

describe('DetachmentsContent reads through the paged loaders', () => {
  it('calls each loader once with the real signature and the parsed filter', async () => {
    await DetachmentsContent({ params: { area: 'NCR', status: 'terminated', preset: 'no_supervisor', q: 'glorietta' } })
    const db = mocks.db

    expect(mocks.loadRows).toHaveBeenCalledTimes(1)
    const [dbArg, filter, ctx] = mocks.loadRows.mock.calls[0]
    expect(dbArg).toBe(mocks.serverDb)
    expect(filter).toMatchObject({ area: 'NCR', status: 'terminated', preset: 'no_supervisor', q: 'glorietta' })
    expect(ctx).toMatchObject({ pinnedIds: [], qTokens: ['glorietta'] })

    expect(mocks.loadIdof).toHaveBeenCalledTimes(1)
    expect(mocks.loadIdof.mock.calls[0]).toEqual([db])
    expect(mocks.loadFacets).toHaveBeenCalledTimes(1)
    expect(mocks.loadFacets.mock.calls[0]).toEqual([db])
  })

  it('never scans idof_entries / the facet columns directly on the client', async () => {
    await DetachmentsContent({ params: {} })
    const tables = mocks.from.mock.calls.map((c) => c[0])
    expect(tables).not.toContain('idof_entries')
    expect(tables.filter((t) => t === 'detachments')).toHaveLength(1) // only the head-count grand total
  })

  it('hands the preset step the loaded rows and the filter, and lets its failure surface (no empty-list fallback)', async () => {
    mocks.loadRows.mockResolvedValue([{ id: 'a', status: 'operational' }])
    mocks.resolvePreset.mockResolvedValueOnce([]) // the preset drops every row, so no per-row reads follow
    await DetachmentsContent({ params: { preset: 'understaffed' } })
    expect(mocks.resolvePreset).toHaveBeenCalledTimes(1)
    expect(mocks.resolvePreset.mock.calls[0][1]).toEqual([{ id: 'a', status: 'operational' }])
    expect(mocks.resolvePreset.mock.calls[0][2]).toMatchObject({ preset: 'understaffed' })
    expect(mocks.resolvePreset.mock.calls[0][0]).toBe(mocks.db)
    expect(mocks.resolvePreset.mock.calls[0][4]).toBe(mocks.serverDb)

    mocks.resolvePreset.mockRejectedValue(new Error('Could not read the coverage health snapshot: boom'))
    await expect(DetachmentsContent({ params: { preset: 'understaffed' } })).rejects.toThrow(/coverage health snapshot/)
  })
})

describe('Main / Sub pills come from the whole universe, not the filtered list', () => {
  const listRow = (id: string, name: string, parent: string | null) => ({
    id, name, detachment_id: null, area: null, city: null, status: 'operational', client_id: null, contact_number: null, email: null,
    address_1: null, address_2: null, uniform_type: null, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
    shift_cutoff_time: null, start_date: null, end_date: null, client_email_recipients: null, primary_contact: null,
    latitude: null, longitude: null, is_dar_enabled: null, parent_detachment_id: parent, clients: null,
  })
  // DetachmentsContent returns <div>{card}<DetachmentsClient {...props} /></div> unrendered: read the props off the element.
  type ClientProps = { sections: { rows: { id: string; relation: unknown }[] }[]; exportParams: Record<string, unknown> }
  const propsOf = (el: unknown): ClientProps =>
    ([] as { props: Record<string, unknown> }[]).concat((el as { props: { children: never } }).props.children).filter(Boolean)
      .map((c) => c.props).find((p) => 'sections' in p) as unknown as ClientProps
  const rowsOf = (el: unknown) => propsOf(el).sections.flatMap((s) => s.rows)

  it('a filtered list holding only a sub still says "Sub of {main}" and a lone main still counts subs it cannot see', async () => {
    // Universe: M has subs S1 + S2; the filter shows M and S1 only (S2 is hidden by it).
    mocks.loadFacets.mockResolvedValue([
      { id: 'M', name: 'Main Mall', parent_detachment_id: null },
      { id: 'S1', name: 'Annex', parent_detachment_id: 'M' },
      { id: 'S2', name: 'Kiosk', parent_detachment_id: 'M' },
      { id: 'X', name: 'Solo', parent_detachment_id: null },
    ])
    mocks.loadRows.mockResolvedValue([listRow('M', 'Main Mall', null), listRow('S1', 'Annex', 'M'), listRow('X', 'Solo', null)])
    const el = await DetachmentsContent({ params: {} })
    const byId = Object.fromEntries(rowsOf(el).map((r) => [r.id, r.relation]))
    expect(byId).toEqual({
      M: { kind: 'main', subCount: 2 },
      S1: { kind: 'sub', mainName: 'Main Mall' },
      X: null,
    })
    // one scan serves the facets AND the pills
    expect(mocks.loadFacets).toHaveBeenCalledTimes(1)
    expect(mocks.loadFacets.mock.calls[0]).toEqual([mocks.db])
  })

  // Failure caught: the list passing the contact name and recipient list, which it does not show, to the client component.
  it('hands the client component no primary contact and no recipient list, which the list does not show', async () => {
    mocks.loadRows.mockResolvedValue([{ ...listRow('M', 'Main Mall', null), primary_contact: 'Pgtap Contact', client_email_recipients: ['ops@example.test'] }])
    const rows = rowsOf(await DetachmentsContent({ params: {} }))
    expect(rows).toHaveLength(1)
    expect(rows[0]).not.toHaveProperty('primary_contact')
    expect(rows[0]).not.toHaveProperty('client_email_recipients')
  })

  it('a sub shown while its main is filtered OUT keeps the main\'s name', async () => {
    mocks.loadFacets.mockResolvedValue([
      { id: 'M', name: 'Main Mall', parent_detachment_id: null },
      { id: 'S1', name: 'Annex', parent_detachment_id: 'M' },
    ])
    mocks.loadRows.mockResolvedValue([listRow('S1', 'Annex', 'M')])
    const el = await DetachmentsContent({ params: { relation: 'sub' } })
    expect(rowsOf(el)[0].relation).toEqual({ kind: 'sub', mainName: 'Main Mall' })
  })

  it('passes ?relation= to the loader\'s filter and to the CSV export params', async () => {
    const el = await DetachmentsContent({ params: { relation: 'main' } })
    expect(mocks.loadRows.mock.calls[0][1]).toMatchObject({ relation: 'main' })
    expect(propsOf(el).exportParams).toMatchObject({ relation: 'main' })
  })

  it('Client Group: reads the groups, hands resolveAndApplyPreset the client list (with client_group_id), and carries ?client_group= into the filter and the CSV export params', async () => {
    mocks.tableRows = {
      clients: [{ id: 'c1', name: 'One', client_number: 1, client_group_id: 'g1', logo_url: null }, { id: 'c2', name: 'Two', client_number: 2, client_group_id: null, logo_url: null }],
      client_groups: [{ id: 'g1', name: 'Ayala Properties' }],
    }
    mocks.loadFacets.mockResolvedValue([{ id: 'a', client_id: 'c1' }, { id: 'b', client_id: 'c1' }, { id: 'c', client_id: 'c2' }, { id: 'd', client_id: null }])
    const el = await DetachmentsContent({ params: { client_group: 'g1' } })
    expect(mocks.loadRows.mock.calls[0][1]).toMatchObject({ clientGroup: 'g1' })
    expect(mocks.resolvePreset.mock.calls[0][2]).toMatchObject({ clientGroup: 'g1' })
    expect(mocks.resolvePreset.mock.calls[0][3]).toEqual([
      expect.objectContaining({ id: 'c1', client_group_id: 'g1' }), expect.objectContaining({ id: 'c2', client_group_id: null }),
    ])
    expect(mocks.from.mock.calls.map((c) => c[0])).toContain('client_groups')
    const p = propsOf(el) as unknown as { exportParams: Record<string, unknown>; groups: unknown; groupCounts: unknown; groupNames: unknown; activeFilters: { key: string; label: string }[] }
    expect(p.exportParams).toMatchObject({ client_group: 'g1' })
    expect(p.groups).toEqual([{ id: 'g1', name: 'Ayala Properties' }])
    expect(p.groupCounts).toEqual({ g1: 2, none: 2 })
    expect(p.activeFilters).toContainEqual(expect.objectContaining({ key: 'client_group', label: 'Group: Ayala Properties' }))
  })

  it('a failed facet/relation read propagates (no silently unbadged list)', async () => {
    mocks.loadFacets.mockRejectedValue(new Error('links down'))
    await expect(DetachmentsContent({ params: {} })).rejects.toThrow('links down')
  })
})

describe('Suggested main / sub groupings card', () => {
  const kids = (el: unknown) => ([] as { type: unknown; props: Record<string, unknown> }[]).concat((el as { props: { children: never } }).props.children).filter(Boolean)
  const cardOf = (el: unknown) => kids(el).find((c) => 'pairs' in c.props)
  const PAIRS = { pairs: [{ mainId: 'm', subId: 's', mainName: 'A', subName: 'A ADHOC', qualifier: 'adhoc' }], dismissed: [] }

  it('loads the suggestions once, with the request day, and mounts the card ABOVE the table', async () => {
    mocks.loadGrouping.mockResolvedValue(PAIRS)
    const el = await DetachmentsContent({ params: {} })
    expect(mocks.loadGrouping).toHaveBeenCalledTimes(1)
    expect(mocks.loadGrouping.mock.calls[0]).toEqual([mocks.db, '2026-10-08'])
    const order = kids(el).map((c) => ('pairs' in c.props ? 'card' : 'sections' in c.props ? 'table' : 'other'))
    expect(order).toEqual(['card', 'table'])
    expect(cardOf(el)?.props).toMatchObject(PAIRS)
  })
  it('an admin who cannot edit Clients never triggers the read and sees no card', async () => {
    mocks.canEditClients = false
    const el = await DetachmentsContent({ params: {} })
    expect(mocks.loadGrouping).not.toHaveBeenCalled()
    expect(cardOf(el)).toBeUndefined()
    expect(kids(el).some((c) => 'sections' in c.props)).toBe(true)
  })
  it('a failed read hides the card but never takes the list down', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.loadGrouping.mockRejectedValue(new Error('read failed'))
    const el = await DetachmentsContent({ params: {} })
    expect(cardOf(el)).toBeUndefined()
    expect(kids(el).some((c) => 'sections' in c.props)).toBe(true)
    expect(spy).toHaveBeenCalledWith('[detachments] grouping suggestions failed', expect.objectContaining({ error: expect.any(Error) }))
    spy.mockRestore()
  })
})

describe('the clients list (search expansion, filter options)', () => {
  it('is read through the paged reader (ranged, id tiebreak), not one capped select', async () => {
    await DetachmentsContent({ params: {} })
    expect(mocks.clientRanges).toEqual([[0, 999]])
  })

  it('a failed clients read propagates to the error boundary (no silent empty list / dropped client-name search)', async () => {
    mocks.clientsError = { message: 'clients down' }
    await expect(DetachmentsContent({ params: { q: 'zeta' } })).rejects.toThrow(/Could not read the client list: clients down/)
    expect(mocks.loadRows).not.toHaveBeenCalled()
  })
})

describe('the Clients section view check', () => {
  it('redirects an admin without the section and never asks the server client for a row', async () => {
    mocks.canViewClients = false
    mocks.canEditClients = false
    await expect(DetachmentsContent({ params: { preset: 'understaffed' } }))
      .rejects.toMatchObject({ digest: expect.stringContaining(';/dashboard;') })
    expect(mocks.loadRows).not.toHaveBeenCalled()
    expect(mocks.resolvePreset).not.toHaveBeenCalled()
  })
})

describe('page.tsx', () => {
  it('renders DetachmentsContent inside a Suspense boundary with the skeleton fallback', async () => {
    const params = { area: 'NCR' }
    const el = await DetachmentsPage({ searchParams: Promise.resolve(params) })
    expect(el.type).toBe(Suspense)
    expect(el.props.fallback.type).toBe(DetachmentsListSkeleton)
    expect(el.props.children.type).toBe(DetachmentsContent)
    expect(el.props.children.props.params).toEqual(params)
  })
})
