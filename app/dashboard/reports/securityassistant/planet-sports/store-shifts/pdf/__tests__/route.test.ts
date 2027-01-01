import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Planet Sports Stores PDF takes the Dashboard's "IDOF authorization as of" date from `?asof=`,
// read exactly as the page does (repeated key → today), and builds its Brand × Area matrix from the
// as-of cohort (`roll.auth.stores` — closed-since stores included), not today's per-store rows.

const { loadShiftRollup, requireSaOrAdmin, getRequestTodayPHT, buildBrandMatrix, buildPsStoresPdfData, renderToBuffer } = vi.hoisted(() => ({
  loadShiftRollup: vi.fn(),
  requireSaOrAdmin: vi.fn(),
  getRequestTodayPHT: vi.fn(),
  buildBrandMatrix: vi.fn(),
  buildPsStoresPdfData: vi.fn(),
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
vi.mock('@/lib/store-shifts/brand-matrix', () => ({ buildBrandMatrix }))
vi.mock('@/lib/store-shifts/pdf/build-ps', () => ({ buildPsStoresPdfData }))
vi.mock('@/lib/store-shifts/pdf/PsStoresSummaryPdf', () => ({ PsStoresSummaryPdf: () => null }))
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
// an auth-only store (closed since the as-of date): in the as-of cohort, absent from today's perStore
const AUTH_ONLY = { id: 'closed-1', name: 'PS Closed Mall', closedOn: '2026-09-20' }
const ROLL = { refDate: TODAY, perStore: [], auth: { stores: [AUTH_ONLY] } }
const MATRIX = { sentinel: 'matrix' }
const call = async (qs: string) => {
  const { GET } = await import('../route')
  return GET(new Request(`http://localhost/dashboard/reports/securityassistant/planet-sports/store-shifts/pdf${qs}`))
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSaOrAdmin.mockResolvedValue(undefined)
  getAdminAccess.mockResolvedValue(viewer())
  getRequestTodayPHT.mockReturnValue(TODAY)
  loadShiftRollup.mockResolvedValue(ROLL)
  buildBrandMatrix.mockReturnValue(MATRIX)
  buildPsStoresPdfData.mockReturnValue({})
  renderToBuffer.mockResolvedValue(Buffer.from('%PDF'))
})

describe('GET planet-sports store-shifts pdf — ?asof', () => {
  it('passes a single valid past ?asof= through to the loader', async () => {
    const res = await call('?asof=2026-09-15')
    expect(res.status).toBe(200)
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

describe('GET planet-sports store-shifts pdf — Brand × Area matrix wiring', () => {
  it('builds the matrix from the as-of cohort (roll.auth.stores), and hands it to the PDF data builder', async () => {
    await call('?asof=2026-09-15')
    expect(buildBrandMatrix).toHaveBeenCalledTimes(1)
    expect(buildBrandMatrix.mock.calls[0][0]).toBe(ROLL.auth.stores)
    expect(buildBrandMatrix.mock.calls[0][0]).toContain(AUTH_ONLY)
    // the matrix the cohort produced is the one the PDF data gets
    expect(buildPsStoresPdfData.mock.calls[0][1]).toBe(MATRIX)
    expect(buildPsStoresPdfData.mock.calls[0][0]).toBe(ROLL)
  })
})

// The PDF uses the same access check as its page: refused viewers load nothing, everyone the page serves still gets the PDF.
describe('GET planet-sports store-shifts pdf — section access', () => {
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
describe('GET planet-sports store-shifts pdf — ?view=territories', () => {
  const territory = (id: string, area: string) => ({
    assignee: { kind: 'unassigned' },
    store: { detachmentId: id, name: `Store ${id}`, storeCode: null, area, city: null, storeRegion: null, lat: 14, lng: 121,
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
  const selection = () => buildPsStoresPdfData.mock.calls[0][4]

  it('hands the builder the ids the screen would list, with the filters in words', async () => {
    const res = await call('?view=territories&region=Other')
    expect(res.status).toBe(200)
    expect([...selection().ids]).toEqual(['in'])
    expect(selection().filterDesc).toBeTruthy()
  })

  it('answers with an error, never an unfiltered PDF, when the territory read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadTerritoryStores.mockRejectedValue(new Error('read failed'))
    const res = await call('?view=territories')
    expect(res.status).toBe(500)
    expect(buildPsStoresPdfData).not.toHaveBeenCalled()
    expect(renderToBuffer).not.toHaveBeenCalled()
  })

  it('without the view reads no territory rows and passes no selection', async () => {
    await call('?region=NCR')
    expect(loadTerritoryStores).not.toHaveBeenCalled()
    expect(selection()).toBeUndefined()
  })
})
