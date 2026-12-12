import { describe, it, expect, vi, beforeEach } from 'vitest'

const readSaPeriods = vi.fn()
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/periods')>()),
  readSaPeriods: (...a: unknown[]) => readSaPeriods(...a),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))

import { getSaInspectionsFiled } from '../inspections-filed'

const P1 = { id: 'p1', period_code: '2026-10A', start_date: '2026-10-01', end_date: '2026-10-15', batch_number: 2 }
const P2 = { id: 'p2', period_code: '2026-10B', start_date: '2026-10-16', end_date: '2026-10-31', batch_number: 2 }

type Res = { count: number | null; error: unknown; status: number }
const OK = (count: number): Res => ({ count, error: null, status: 200 })
const TABLES = ['sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_det', 'sa_inspections_planet_sports_det']

/** Chainable stand-in recording the submitted_at bounds each count query used. */
function fakeClient(byTable: Record<string, Res>, bounds: Record<string, string[]> = {}) {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is']) q[m] = () => q
      for (const m of ['gte', 'lte']) q[m] = (_c: string, v: string) => { (bounds[table] ??= []).push(v); return q }
      q.then = (resolve: (r: Res) => unknown) => resolve(byTable[table])
      return q
    },
  }
}
const healthy = (): Record<string, Res> => Object.fromEntries(TABLES.map((t, i) => [t, OK(i + 1)]))

beforeEach(() => {
  vi.clearAllMocks()
  readSaPeriods.mockResolvedValue({ ok: true, periods: [P2, P1] })
})

describe('getSaInspectionsFiled', () => {
  it('healthy reads: the four counts are summed', async () => {
    expect(await getSaInspectionsFiled(fakeClient(healthy()), 'sa1')).toEqual({ ok: true, total: 10 })
  })

  it('counts inside the CURRENT period window', async () => {
    const bounds: Record<string, string[]> = {}
    await getSaInspectionsFiled(fakeClient(healthy(), bounds), 'sa1')
    expect(bounds.sa_inspections_sp).toEqual(['2026-10-15T16:00:00.000Z', '2026-10-31T15:59:59.999Z'])
  })

  it('a successful read with no current period uses the newest period', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [P1] })
    const bounds: Record<string, string[]> = {}
    await getSaInspectionsFiled(fakeClient(healthy(), bounds), 'sa1')
    expect(bounds.sa_inspections_sp?.[0]).toBe('2026-09-30T16:00:00.000Z')
  })

  it('a successful read with no periods at all keeps the trailing-30-days window', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    const bounds: Record<string, string[]> = {}
    const r = await getSaInspectionsFiled(fakeClient(healthy(), bounds), 'sa1')
    expect(r).toEqual({ ok: true, total: 10 })
    expect(bounds.sa_inspections_sp).toEqual(['2026-09-19T16:00:00.000Z', '2026-10-20T15:59:59.999Z'])
  })

  it('a genuine zero is a zero', async () => {
    const zeros = Object.fromEntries(TABLES.map((t) => [t, OK(0)]))
    expect(await getSaInspectionsFiled(fakeClient(zeros), 'sa1')).toEqual({ ok: true, total: 0 })
  })

  it('periods unreadable → unavailable, and no count query is made', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    const from = vi.fn()
    expect(await getSaInspectionsFiled({ from }, 'sa1')).toEqual({ ok: false })
    expect(from).not.toHaveBeenCalled()
  })

  it.each(TABLES)('a failed count on %s → unavailable, not a too-low sum', async (t) => {
    const reads = { ...healthy(), [t]: { count: null, error: { message: 'boom' }, status: 500 } }
    expect(await getSaInspectionsFiled(fakeClient(reads), 'sa1')).toEqual({ ok: false })
  })

  it('a count that never reached the server (status 0) → unavailable', async () => {
    const reads = { ...healthy(), sa_inspections_det: { count: null, error: null, status: 0 } }
    expect(await getSaInspectionsFiled(fakeClient(reads), 'sa1')).toEqual({ ok: false })
  })

  it('a null count with no error is not a zero → unavailable', async () => {
    const reads = { ...healthy(), sa_inspections_det: { count: null, error: null, status: 200 } }
    expect(await getSaInspectionsFiled(fakeClient(reads), 'sa1')).toEqual({ ok: false })
  })

  it('a throw (e.g. the 2027 B2 period throw) → unavailable', async () => {
    readSaPeriods.mockRejectedValue(new Error('boom'))
    expect(await getSaInspectionsFiled(fakeClient(healthy()), 'sa1')).toEqual({ ok: false })
  })
})
