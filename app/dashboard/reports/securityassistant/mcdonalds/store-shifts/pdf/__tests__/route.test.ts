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
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT }))
vi.mock('@/lib/store-shifts/pdf/build', () => ({ buildStoresPdfData }))
vi.mock('@/lib/mcdo-stores/pdf/StoresSummaryPdf', () => ({ StoresSummaryPdf: () => null }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer }))

const TODAY = '2026-10-06'
const call = async (qs: string) => {
  const { GET } = await import('../route')
  return GET(new Request(`http://localhost/dashboard/reports/securityassistant/mcdonalds/store-shifts/pdf${qs}`))
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSaOrAdmin.mockResolvedValue(undefined)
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
