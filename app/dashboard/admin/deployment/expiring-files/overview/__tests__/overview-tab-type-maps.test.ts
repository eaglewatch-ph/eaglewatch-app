import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const recordMap = new Map([['t-nbi', 'nbi_clearance']])
  const eventMap = new Map([['t-nbi', 'nbi_clearance'], ['t-lic', 'lesc']])
  return {
    recordMap,
    eventMap,
    loadExpiringStrip: vi.fn(async () => ({ 30: { byType: {} } })),
    getTypeIdByKey: vi.fn(async () => ({})),
    loadRenewedPage: vi.fn(async () => ({ rows: [], total: 0 })),
    loadRenewedSourceCounts: vi.fn(async (_w: number): Promise<unknown> => ({ total: 12, hand: 5, import: 4, renewal: 3 })),
    loadDetachmentDocRows: vi.fn(async () => null),
    loadExpiredHistory: vi.fn(async () => ({ months: ['2025-12', '2026-01'], totals: [] })),
    loadDueByMonth: vi.fn(async () => ({ overdue: { total: 0, perType: {} }, months: [] })),
    loadOffScreen: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true, rows: [], trackingStart: null })),
    loadClinicEpisodes: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ backlog: 0, cohorts: [] })),
    access: null as null | { isAdmin: boolean; canEdit: boolean },
  }
})

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: async () => h.recordMap,
  getDoc201EventTypeMap: async () => h.eventMap,
}))
vi.mock('../queries', () => ({
  getCommittedBatches: async () => [],
  getCommittedBatchesResult: async () => ({ batches: [], failed: false }),
  loadMovementSummary: async () => ({}),
  loadExpiringStrip: h.loadExpiringStrip,
  getTypeIdByKey: h.getTypeIdByKey,
  loadRenewedPage: h.loadRenewedPage,
  loadRenewedSourceCounts: h.loadRenewedSourceCounts,
  loadRankedByDetachment: async () => ({ ok: true, rows: [] }),
  loadDetachmentDocRows: h.loadDetachmentDocRows,
  loadDueByMonth: h.loadDueByMonth,
  loadExpiredHistory: h.loadExpiredHistory,
  loadOffScreenLicenseChanges: h.loadOffScreen,
}))
vi.mock('../../import/unfinished', () => ({ loadUnfinishedDoc201Imports: async () => [] }))
vi.mock('@/lib/doc201/clinic-planner-server', () => ({ loadClinicEpisodes: h.loadClinicEpisodes }))
vi.mock('@/lib/doc201/measured-flow-server', () => ({ loadMeasuredClinicFlow: async () => ({}) }))
vi.mock('@/lib/doc201/backlog-target-server', () => ({ loadDoc201Targets: async () => ({ backlog: null, expiring: null }) }))
vi.mock('@/lib/doc201/detachment-targets-server', () => ({
  loadDetachmentTarget: async () => null,
  loadDetachmentTargets: async () => new Map(),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => h.access,
  canEditSection: (a: { canEdit: boolean } | null) => !!a?.canEdit,
}))
// Child sections are created as elements but never rendered, so they need no mocks: only the loader inputs matter.

type Node = { props?: Record<string, any>; type?: unknown } | null
/** Elements (anywhere in the tree) whose props contain every given key. */
function findProps(tree: unknown, keys: string[]): Record<string, any>[] {
  const found: Record<string, any>[] = []
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(walk)
    const node = n as Node
    if (node?.props && keys.every((k) => k in node.props!)) found.push(node.props!)
    if (node?.props) Object.values(node.props).forEach(walk)
  }
  walk(tree)
  return found
}

describe('OverviewTab streaming sections', () => {
  it('renders every anchored section in the shell, before any panel data', async () => {
    vi.resetModules()
    const { default: OverviewTab } = await import('../OverviewTab')
    const tree = await OverviewTab({ sp: {} })
    const ids = findProps(tree, ['id', 'className']).map((p) => p.id)
    // The two conditional sections (column drops / trend) need >=2 batches; the rest are always there.
    for (const id of ['freshness', 'movement', 'renewed', 'expiring-soon', 'due-by-month', 'capacity', 'history', 'by-detachment']) {
      expect(ids).toContain(id)
    }
  })

  it('lays the sections out in the agreed order, matching the jump chips, with Capacity inside Due by month and the licence-free Import health group last', async () => {
    vi.resetModules()
    h.access = { isAdmin: true, canEdit: false }
    const { default: OverviewTab } = await import('../OverviewTab')
    const tree = await OverviewTab({ sp: {} })
    // Section ids in DOCUMENT order (the walker visits props.children depth-first, in order).
    const order: string[] = []
    const walk = (n: any) => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) return n.forEach(walk)
      if (n.props?.id && typeof n.props.id === 'string' && n.type === 'section') order.push(n.props.id)
      if (n.props) Object.values(n.props).forEach(walk)
    }
    walk(tree)
    expect(order.filter((id) => !['capacity'].includes(id))).toEqual([
      'history', 'by-detachment', 'hard-copies', 'renewed', 'expiring-soon', 'due-by-month', 'movement',
      'import-health', 'freshness', 'license-offscreen',
    ].filter((id) => order.includes(id)))
    // Import health is the LAST top-level section, and Freshness / licence changes sit after it (inside the group).
    expect(order.indexOf('import-health')).toBeGreaterThan(order.indexOf('movement'))
    expect(order.indexOf('freshness')).toBeGreaterThan(order.indexOf('import-health'))
    expect(order.indexOf('license-offscreen')).toBeGreaterThan(order.indexOf('freshness'))
    // The jump chips run in the same order, with ONE Import health chip and no chip for the panels inside it.
    const chips = (findProps(tree, ['items'])[0]?.items as { id: string }[]).map((i) => i.id)
    expect(chips).toEqual(['history', 'by-detachment', 'hard-copies', 'renewed', 'expiring-soon', 'due-by-month', 'movement', 'import-health'])
    // Capacity is the planner INSIDE Due by month (its own div, after the calendar), not a section of its own.
    const dueProps = findProps(tree, ['id', 'className']).map((p) => p.id)
    expect(dueProps).toContain('capacity')
    expect(order).not.toContain('capacity')
    h.access = null
  })

  it('gives ONLY the Renewed (event) reader the event map; record readers keep the seven-type map', async () => {
    vi.resetModules()
    const sections = await import('../OverviewSections')
    await sections.RenewedSlot({ windowDays: 14, page: 1, source: null, perPage: 25, sort: { key: 'renewed', dir: 'desc' } })
    await sections.ExpiringStripSlot({ today: '2026-11-05' })
    await sections.ByDetachmentSlot({ today: '2026-11-05', sel: 'det-1' })

    expect(h.loadRenewedPage).toHaveBeenCalledWith(expect.objectContaining({ typeMapArg: h.eventMap }))
    expect(h.loadExpiringStrip).toHaveBeenCalledWith('2026-11-05', h.recordMap)
    expect(h.getTypeIdByKey).toHaveBeenCalledWith(h.recordMap)
    expect(h.loadDetachmentDocRows).toHaveBeenCalledWith('det-1', '2026-11-05', h.recordMap)
    // The record map must stay licence-free: otherwise the strip counts Security License records AND licence dates.
    expect([...h.recordMap.values()]).not.toContain('lesc')
  })

  it('hands the by-detachment table the targets page\'s edit permission (editing admin only)', async () => {
    vi.resetModules()
    const sections = await import('../OverviewSections')
    const flag = async () => findProps(await sections.ByDetachmentSlot({ today: '2026-11-05', sel: null }), ['canEditTargets'])[0]?.canEditTargets
    h.access = null
    expect(await flag()).toBe(false)
    h.access = { isAdmin: true, canEdit: false }
    expect(await flag()).toBe(false)
    h.access = { isAdmin: false, canEdit: true }
    expect(await flag()).toBe(false)
    h.access = { isAdmin: true, canEdit: true }
    expect(await flag()).toBe(true)
    h.access = null
  })

  it('the licence-change card (section, jump chip and loader) is admin tier only', async () => {
    vi.resetModules()
    const { default: OverviewTab } = await import('../OverviewTab')
    const sections = await import('../OverviewSections')
    const ids = (tree: unknown) => findProps(tree, ['id', 'className']).map((p) => p.id)
    // The card has no chip of its own any more: it sits in the Import health group, whose hash handling is told about it.
    const groupAnchors = (tree: unknown) => findProps(tree, ['innerIds'])[0]?.innerIds as string[]

    h.access = { isAdmin: false, canEdit: true }
    let tree = await OverviewTab({ sp: {} })
    expect(ids(tree)).not.toContain('license-offscreen')
    expect(groupAnchors(tree)).not.toContain('license-offscreen')
    h.loadOffScreen.mockClear()
    expect(await sections.LicenseOffScreenSlot({ today: '2026-11-05' })).toBeNull()
    expect(h.loadOffScreen).not.toHaveBeenCalled()

    h.access = { isAdmin: true, canEdit: false }
    tree = await OverviewTab({ sp: {} })
    expect(ids(tree)).toContain('license-offscreen')
    expect(groupAnchors(tree)).toContain('license-offscreen')
    expect(await sections.LicenseOffScreenSlot({ today: '2026-11-05' })).not.toBeNull()
    expect(h.loadOffScreen).toHaveBeenCalledWith('2026-11-05')
    h.access = null
  })

  it('parses ?rsrc / ?rper / ?rsort through their allowlists and hands them to the Renewed slot', async () => {
    vi.resetModules()
    const { default: OverviewTab } = await import('../OverviewTab')
    const find = (tree: unknown) => findProps(tree, ['windowDays', 'page', 'source', 'perPage', 'sort'])

    let found = find(await OverviewTab({ sp: { rsrc: 'hand', rpage: '2', rper: '50', rsort: 'guard:asc' } }))
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ source: 'hand', page: 2, perPage: 50, sort: { key: 'guard', dir: 'asc' } })

    found = find(await OverviewTab({ sp: { rsrc: 'nope', rper: '7', rsort: 'bogus:up' } }))
    expect(found[0]).toMatchObject({ source: null, perPage: 10, sort: { key: 'renewed', dir: 'desc' } })

    // The slot forwards the same values to the loader and the client section.
    const sections = await import('../OverviewSections')
    h.loadRenewedPage.mockClear()
    await sections.RenewedSlot({ windowDays: 14, page: 2, source: 'hand', perPage: 50, sort: { key: 'guard', dir: 'asc' } })
    expect(h.loadRenewedPage).toHaveBeenCalledWith(expect.objectContaining({
      source: 'hand', page: 2, perPage: 50, sort: { key: 'guard', dir: 'asc' },
    }))
  })

  it('parses ?hist and ?hy for the history slot', async () => {
    vi.resetModules()
    const { default: OverviewTab } = await import('../OverviewTab')
    const find = (tree: unknown) => findProps(tree, ['scopeDetachment', 'view', 'yearParam'])
    expect(find(await OverviewTab({ sp: { hist: 'neuro', hy: '2026' } }))[0]).toMatchObject({ view: 'neuro', yearParam: '2026' })
    expect(find(await OverviewTab({ sp: { hist: 'junk' } }))[0]).toMatchObject({ view: 'all' })

    const sections = await import('../OverviewSections')
    const slot = await sections.HistorySlot({
      today: '2026-11-05', scopeDetachment: null, scopeLabel: '', view: 'neuro', yearParam: '2025',
    })
    expect(findProps(slot, ['initialYear', 'view'])[0]).toMatchObject({ initialYear: '2025', view: 'neuro' })
    // Unknown year -> the default (the year of today when on the axis, else the latest).
    const bad = await sections.HistorySlot({
      today: '2026-11-05', scopeDetachment: null, scopeLabel: '', view: 'all', yearParam: '1999',
    })
    expect(findProps(bad, ['initialYear'])[0].initialYear).toBe('2026')
    // Only a year that came from a valid ?hy= counts as chosen (the KPI-sheet copy follows it).
    expect(findProps(slot, ['initialYearExplicit'])[0].initialYearExplicit).toBe(true)
    expect(findProps(bad, ['initialYearExplicit'])[0].initialYearExplicit).toBe(false)
  })

  it('renders the capacity panel from the clinic episodes (backlog and monthly cohorts)', async () => {
    vi.resetModules()
    h.loadClinicEpisodes.mockClear()
    h.loadClinicEpisodes.mockResolvedValueOnce({ backlog: 7, cohorts: [{ month: '2026-12', count: 3 }] })
    const sections = await import('../OverviewSections')
    const slot = await sections.CapacitySlot({ today: '2026-11-05' })
    expect(findProps(slot, ['backlog', 'monthlyCohorts', 'startDate'])[0])
      .toMatchObject({ backlog: 7, monthlyCohorts: [{ month: '2026-12', count: 3 }], startDate: '2026-11-05' })
    expect(h.loadClinicEpisodes).toHaveBeenCalledWith(expect.anything(), '2026-11-05')
  })

  it('degrades the capacity panel to a quiet note when the clinic episodes read failed', async () => {
    vi.resetModules()
    h.loadClinicEpisodes.mockResolvedValueOnce(null)
    const sections = await import('../OverviewSections')
    const slot = await sections.CapacitySlot({ today: '2026-11-05' })
    expect(findProps(slot, ['backlog'])).toHaveLength(0)
    expect(JSON.stringify(slot)).toContain('unavailable')
  })

  it('reads the per-source counts for the chosen window once and hands them to RenewedSection as plain data', async () => {
    vi.resetModules()
    const sections = await import('../OverviewSections')
    h.loadRenewedSourceCounts.mockClear()
    const slot = await sections.RenewedSlot({ windowDays: 30, page: 1, source: null, perPage: 25, sort: { key: 'renewed', dir: 'desc' } })
    expect(h.loadRenewedSourceCounts).toHaveBeenCalledTimes(1)
    expect(h.loadRenewedSourceCounts).toHaveBeenCalledWith(30)
    const found = findProps(slot, ['source', 'windowDays'])
    expect(found[0].counts).toEqual({ total: 12, hand: 5, import: 4, renewal: 3 })

    // A failed read arrives as null: the section is still rendered, just without a breakdown.
    h.loadRenewedSourceCounts.mockResolvedValueOnce(null)
    const failed = await sections.RenewedSlot({ windowDays: 14, page: 1, source: null, perPage: 25, sort: { key: 'renewed', dir: 'desc' } })
    const foundFailed = findProps(failed, ['source', 'windowDays'])
    expect(foundFailed).toHaveLength(1)
    expect(foundFailed[0].counts).toBeNull()
  })
})
