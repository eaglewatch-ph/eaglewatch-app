// The stats PDF route: a FAILED period lookup or roster read is a retryable 503 with a plain sentence - never a 404
// "Unknown period" and never an empty-roster PDF. A successful read that finds nothing keeps its answer.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const PERIOD = { id: 'p1', period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' }
const ROSTER = [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana', employee_type: 'sa' } }]
type Res = { data: unknown; error: unknown; status?: number }
const state: { period: Res; roster: Res } = { period: { data: PERIOD, error: null }, roster: { data: ROSTER, error: null, status: 200 } }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (t: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order']) q[m] = () => q
      q.maybeSingle = async () => state.period
      q.then = (res: (v: unknown) => unknown) => res(t === 'detachment_supervisors' ? state.roster : { data: [], error: null, status: 200 })
      return q
    },
  })),
}))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ resolveSaViewer: vi.fn(async () => ({ elevated: true })) }))
vi.mock('@/lib/sa-payroll/window-dmc', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/window-dmc')>()),
  loadWindowDmcsBySa: vi.fn(async () => ({ ok: true, bySa: new Map() })),
}))
const loadLedgers = vi.fn()
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: (...a: unknown[]) => loadLedgers(...a) }))
vi.mock('@/lib/sa-payroll/stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/stats')>()),
  ledgerToKpis: () => ({
    workedMins: 600, regularMins: 570, otMins: 30, activeMins: 540, idleMins: 60, idlePct: 10, bucketMins: { mcdo: 0, operation: 0, admin: 0 },
    dutyCount: 1, dayOffCount: 0, dayOffWorkMins: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 0,
  }),
}))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn(async () => Buffer.from('pdf')) }))
vi.mock('@/lib/dashboard/export/pdf/SaPayrollStatsPdf', () => ({ SaPayrollStatsPdf: () => null }))
vi.mock('@/lib/pdf/error-response', () => ({ pdfErrorResponse: (_p: string, e: unknown) => { throw e } }))

import { GET } from '@/app/dashboard/reports/securityassistant/payroll/stats/export-pdf/route'
import { renderToBuffer } from '@react-pdf/renderer'

const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
const get = () => GET(new Request('http://x/stats/export-pdf?period=p1'))

beforeEach(() => {
  vi.clearAllMocks()
  state.period = { data: PERIOD, error: null }
  state.roster = { data: ROSTER, error: null, status: 200 }
  loadLedgers.mockImplementation(async (_c: unknown, a: { saIds: string[] }) => ({
    ledgers: new Map(a.saIds.map((id) => [id, {}])), incompleteSaIds: [], settingsFallback: false,
  }))
})

describe('stats PDF - period lookup', () => {
  it('a failed lookup is a retryable 503, not a 404 "Unknown period"', async () => {
    state.period = { data: null, error: { message: 'boom' } }
    const res = await get()
    expect(res.status).toBe(503)
    expect(await res.text()).toBe("Couldn't load payroll periods — try the export again in a moment.")
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(errorLog).toHaveBeenCalledWith('[sa-payroll-stats-pdf] period lookup failed', expect.anything())
    expect(renderToBuffer).not.toHaveBeenCalled()
  })
  it('a lookup that never reached the server (status 0, no error object) is a 503 too, not a 404', async () => {
    state.period = { data: null, error: null, status: 0 }
    const res = await get()
    expect(res.status).toBe(503)
    expect(renderToBuffer).not.toHaveBeenCalled()
  })
  it('a successful lookup that finds no such period is still 404', async () => {
    state.period = { data: null, error: null }
    const res = await get()
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('Unknown period')
  })
})

describe('stats PDF - SA roster read', () => {
  it.each([
    ['errors', { data: null, error: { message: 'boom' }, status: 500 }],
    ['never reached the server (status 0)', { data: null, error: null, status: 0 }],
  ] as Array<[string, Res]>)('roster read %s: 503 with the assignments sentence, no PDF, no ledger load', async (_n, res) => {
    state.roster = res
    const r = await get()
    expect(r.status).toBe(503)
    expect(await r.text()).toBe("Couldn't load SA assignments — try the export again in a moment.")
    expect(r.headers.get('Cache-Control')).toBe('no-store')
    expect(errorLog).toHaveBeenCalledWith('[sa-payroll-stats-pdf] SA roster read failed', expect.anything())
    expect(renderToBuffer).not.toHaveBeenCalled()
    expect(loadLedgers).not.toHaveBeenCalled()
  })
  it('a healthy roster renders the PDF', async () => {
    expect((await get()).status).toBe(200)
    expect(renderToBuffer).toHaveBeenCalledTimes(1)
  })
})
