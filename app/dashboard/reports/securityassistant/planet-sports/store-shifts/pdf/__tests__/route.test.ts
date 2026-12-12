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
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT }))
vi.mock('@/lib/store-shifts/brand-matrix', () => ({ buildBrandMatrix }))
vi.mock('@/lib/store-shifts/pdf/build-ps', () => ({ buildPsStoresPdfData }))
vi.mock('@/lib/store-shifts/pdf/PsStoresSummaryPdf', () => ({ PsStoresSummaryPdf: () => null }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer }))

const TODAY = '2026-10-06'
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
