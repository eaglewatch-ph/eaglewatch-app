import { describe, it, expect, vi, beforeEach } from 'vitest'

// The McDonald's Stores PDF takes the Dashboard's "IDOF authorization as of" date from `?asof=`.
// It must read it exactly as the page does (repeated key → today), so the PDF and the screen
// can never disagree about which day's IDOF they show.

const { loadShiftRollup, requireSaOrAdmin, getRequestTodayPHT, buildStoresPdfData, renderToBuffer } = vi.hoisted(() => ({
  loadShiftRollup: vi.fn(),
  requireSaOrAdmin: vi.fn(),
  getRequestTodayPHT: vi.fn(),
  buildStoresPdfData: vi.fn(),
  renderToBuffer: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn().mockResolvedValue({ tag: 'client' }) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
const { getAdminAccess } = vi.hoisted(() => ({ getAdminAccess: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-rbac/access')>('@/lib/admin-rbac/access')),
  getAdminAccess,
}))
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT }))
vi.mock('@/lib/store-shifts/pdf/build', () => ({ buildStoresPdfData }))
vi.mock('@/lib/mcdo-stores/pdf/StoresSummaryPdf', () => ({ StoresSummaryPdf: () => null }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer }))
const { loadTerritoryStores } = vi.hoisted(() => ({ loadTerritoryStores: vi.fn() }))
vi.mock('@/lib/sa-territories/load', () => ({
  loadTerritoryStores, logReadFailure: vi.fn(), resolveTerritoryClientId: vi.fn(),
}))

const TODAY = '2026-10-06'
// An admin whose classification may view the SA reports section; override per case.
const viewer = (over: Record<string, unknown> = {}) => ({
  isActive: true, userId: 'u1', roles: ['admin'], isAdmin: true, isSuperAdmin: false, isDepartmentManager: false,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set<string>(), ...over,
})
const NO_SECTION = { restrictions: new Set(['operations:reports-sa:read']) }
const call = async (qs: string) => {
  const { GET } = await import('../route')
  return GET(new Request(`http://localhost/dashboard/reports/securityassistant/mcdonalds/store-shifts/pdf${qs}`))
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSaOrAdmin.mockResolvedValue(undefined)
  getAdminAccess.mockResolvedValue(viewer())
  getRequestTodayPHT.mockReturnValue(TODAY)
  loadShiftRollup.mockResolvedValue({ refDate: TODAY, auth: { stores: [] } })
  buildStoresPdfData.mockReturnValue({})
  renderToBuffer.mockResolvedValue(Buffer.from('%PDF'))
})

describe('GET mcdonalds store-shifts pdf — ?asof', () => {
  it('passes a single valid past ?asof= through to the loader', async () => {
    const res = await call('?asof=2026-09-15')
    expect(res.status).toBe(200)
    expect(loadShiftRollup).toHaveBeenCalledTimes(1)
    expect(loadShiftRollup.mock.calls[0][2]).toEqual({ authAsOf: '2026-09-15' })
  })

  it('a repeated ?asof key falls back to today, like the page', async () => {
    const res = await call('?asof=2026-09-15&asof=2026-09-01')
    expect(res.status).toBe(200)
    expect(loadShiftRollup.mock.calls[0][2]).toEqual({ authAsOf: TODAY })
  })

  it('no ?asof, a future date and a malformed date all mean today', async () => {
    for (const qs of ['', '?asof=2026-10-07', '?asof=garbage']) {
      loadShiftRollup.mockClear()
      await call(qs)
      expect(loadShiftRollup.mock.calls[0][2]).toEqual({ authAsOf: TODAY })
    }
  })
})

// The PDF uses the same access check as its page: refused viewers load nothing, everyone the page serves still gets the PDF.
describe('GET mcdonalds store-shifts pdf — section access', () => {
  it('refuses an admin without the section, before anything is loaded', async () => {
    getAdminAccess.mockResolvedValue(viewer(NO_SECTION))
    const res = await call('')
    expect(res.status).toBe(403)
    expect(loadShiftRollup).not.toHaveBeenCalled()
    expect(renderToBuffer).not.toHaveBeenCalled()
  })

  it.each([
    ['an admin with the section', {}],
    ['an admin who also holds the sa role, with no classification', { ...NO_SECTION, roles: ['admin', 'sa'], classifications: [] }],
    ['a plain SA', { roles: ['sa'], isAdmin: false, classifications: [] }],
  ])('serves %s', async (_who, over) => {
    getAdminAccess.mockResolvedValue(viewer(over))
    const res = await call('')
    expect(res.status).toBe(200)
    expect(loadShiftRollup).toHaveBeenCalledTimes(1)
  })
})

// The Territories PDF must print the list on screen, not the whole client: the stores come from the Territories predicate.
describe('GET mcdonalds store-shifts pdf — ?view=territories', () => {
  const territory = (id: string, area: string, storeRegion: string | null = null) => ({
    assignee: { kind: 'unassigned' },
    store: { detachmentId: id, name: `Store ${id}`, storeCode: null, area, city: null, storeRegion, lat: 14, lng: 121,
      status: 'operational', saEmployeeIds: [], needsReview: false, needsReviewReason: null },
  })
  const store = (id: string) => ({
    id, name: `Store ${id}`, brand: null, saRefs: [], dayHours: 12, nightHours: null, basis: 'window', slotsTotal: 1,
    slotsFilled: 1, windowState: { day: 'complete', night: 'blank' },
  })
  beforeEach(() => {
    loadShiftRollup.mockResolvedValue({ refDate: TODAY, auth: { stores: [] }, perStore: [store('in'), store('out')], dq: [], rows: [] })
    loadTerritoryStores.mockResolvedValue({ stores: [territory('in', 'Cebu'), territory('out', 'NCR')], sas: [] })
  })
  const selection = () => buildStoresPdfData.mock.calls[0][3]

  it('hands the builder the ids the screen would list, with the filters in words', async () => {
    const res = await call('?view=territories&region=Region+3')
    expect(res.status).toBe(200)
    expect([...selection().ids]).toEqual(['in'])
    expect(selection().filterDesc).toBeTruthy()
  })

  it("hands the builder the screen's SA names, never the roll-up's other supervisors", async () => {
    const held = { ...territory('in', 'Cebu'), assignee: { kind: 'sa', employeeId: 'a' } }
    loadTerritoryStores.mockResolvedValue({
      stores: [held, territory('out', 'NCR')], sas: [{ employeeId: 'a', name: 'Ana' }],
    })
    const other = [{ name: 'Vic Supervisor', employeeId: 'v' }]
    loadShiftRollup.mockResolvedValue({
      refDate: TODAY, auth: { stores: [] }, dq: [], rows: [],
      perStore: [
        ...['in', 'out', 'extra'].map((id) => ({ ...store(id), saRefs: other })),
        { ...store('extra-sa'), saRefs: [...other, { name: 'Ana Rollup', employeeId: 'a' }] },
      ],
    })
    await call('?view=territories')
    expect(Object.fromEntries(selection().saText)).toEqual({ in: 'Ana', out: '', extra: '', 'extra-sa': 'Ana' })
  })

  it('answers with an error, never a PDF missing a listed store the roll-up lacks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadShiftRollup.mockResolvedValue({ refDate: TODAY, auth: { stores: [] }, perStore: [store('in')], dq: [], rows: [] })
    const res = await call('?view=territories')
    expect(res.status).toBe(500)
    expect(buildStoresPdfData).not.toHaveBeenCalled()
  })

  it('filters to a region only a roll-up store has, never printing every region instead', async () => {
    loadShiftRollup.mockResolvedValue({
      refDate: TODAY, auth: { stores: [] }, dq: [], rows: [],
      perStore: [store('in'), store('out'), { ...store('extra'), area: 'Bohol' }],
    })
    await call('?view=territories&region=Bohol')
    expect([...selection().ids]).toEqual(['extra'])
  })

  it('"No group" prints only a store the roll-up alone has, never every store instead', async () => {
    loadTerritoryStores.mockResolvedValue({ stores: [territory('in', 'Cebu', 'NORTH'), territory('out', 'NCR', 'NORTH')], sas: [] })
    loadShiftRollup.mockResolvedValue({
      refDate: TODAY, auth: { stores: [] }, dq: [], rows: [], perStore: [store('in'), store('out'), store('extra')],
    })
    await call('?view=territories&group=none')
    expect([...selection().ids]).toEqual(['extra'])
  })

  it('answers with an error, never an unfiltered PDF, when the territory read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadTerritoryStores.mockRejectedValue(new Error('read failed'))
    const res = await call('?view=territories')
    expect(res.status).toBe(500)
    expect(buildStoresPdfData).not.toHaveBeenCalled()
    expect(renderToBuffer).not.toHaveBeenCalled()
  })

  it('without the view reads no territory rows and passes no selection', async () => {
    await call('?region=NCR')
    expect(loadTerritoryStores).not.toHaveBeenCalled()
    expect(selection()).toBeUndefined()
  })
})
