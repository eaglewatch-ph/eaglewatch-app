import { describe, it, expect, vi, beforeEach } from 'vitest'

const readSaPeriods = vi.fn()
const readFirstSoundoffDates = vi.fn()

vi.mock('@/lib/sa-payroll/periods', () => ({ readSaPeriods: (...a: unknown[]) => readSaPeriods(...a) }))
vi.mock('@/lib/sa-payroll/roster', () => ({ readFirstSoundoffDates: (...a: unknown[]) => readFirstSoundoffDates(...a) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))

import { getSaPayrollStatus } from '../payroll'

const P1 = { id: 'p1', period_code: '2026-10A', start_date: '2026-10-01', end_date: '2026-10-15', batch_number: 2 }
const P2 = { id: 'p2', period_code: '2026-10B', start_date: '2026-10-16', end_date: '2026-10-31', batch_number: 2 }

type Res = { data: unknown[] | null; error: unknown; status: number }
const OK = (data: unknown[]): Res => ({ data, error: null, status: 200 })

/** Chainable stand-in: every query on a table resolves to that table's canned result. */
function fakeClient(byTable: Record<string, Res>) {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in']) q[m] = () => q
      q.then = (resolve: (r: Res) => unknown) => resolve(byTable[table])
      return q
    },
  }
}
const healthy = () => ({
  v_sa_payroll_dmc_rows: OK([]),
  payroll_periods: OK([{ id: 'p1', dmc_submission_date: '2026-10-18' }]),
})

beforeEach(() => {
  vi.clearAllMocks()
  readSaPeriods.mockResolvedValue({ ok: true, periods: [P2, P1] })
  readFirstSoundoffDates.mockResolvedValue({ ok: true, dates: { sa1: '2026-09-01' } })
})

describe('getSaPayrollStatus — a failed read is unavailable, never not_started', () => {
  it('healthy reads → a real reading (not unavailable)', async () => {
    const r = await getSaPayrollStatus(fakeClient(healthy()), 'sa1')
    expect(r.unavailable).not.toBe(true)
    expect(r).toMatchObject({ status: 'not_started', owedCount: 1, oldestOwedPeriodId: 'p1' })
  })
  it('successful periods read with no periods → not_started (legitimately nothing)', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    const r = await getSaPayrollStatus(fakeClient(healthy()), 'sa1')
    expect(r.unavailable).not.toBe(true)
    expect(r).toMatchObject({ status: 'not_started', owedCount: 0 })
  })
  it('periods read failure → unavailable', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    expect(await getSaPayrollStatus(fakeClient(healthy()), 'sa1')).toEqual({ unavailable: true })
  })
  it('first-sound-off read failure → unavailable', async () => {
    readFirstSoundoffDates.mockResolvedValue({ ok: false })
    expect(await getSaPayrollStatus(fakeClient(healthy()), 'sa1')).toEqual({ unavailable: true })
  })
  it('DMC-evidence read error → unavailable', async () => {
    const c = fakeClient({ ...healthy(), v_sa_payroll_dmc_rows: { data: null, error: { message: 'boom' }, status: 500 } })
    expect(await getSaPayrollStatus(c, 'sa1')).toEqual({ unavailable: true })
  })
  it('DMC-evidence network failure (status 0, no error) → unavailable', async () => {
    const c = fakeClient({ ...healthy(), v_sa_payroll_dmc_rows: { data: null, error: null, status: 0 } })
    expect(await getSaPayrollStatus(c, 'sa1')).toEqual({ unavailable: true })
  })
  it('deadline read error → unavailable', async () => {
    const c = fakeClient({ ...healthy(), payroll_periods: { data: null, error: { message: 'boom' }, status: 500 } })
    expect(await getSaPayrollStatus(c, 'sa1')).toEqual({ unavailable: true })
  })
  it('deadline read status 0 → unavailable', async () => {
    const c = fakeClient({ ...healthy(), payroll_periods: { data: null, error: null, status: 0 } })
    expect(await getSaPayrollStatus(c, 'sa1')).toEqual({ unavailable: true })
  })
  it('a read that returns no rows array and no error is not an empty list → unavailable (never "nothing submitted")', async () => {
    const c = fakeClient({ ...healthy(), v_sa_payroll_dmc_rows: { data: null, error: null, status: 200 } })
    expect(await getSaPayrollStatus(c, 'sa1')).toEqual({ unavailable: true })
  })
  it('the unavailable answer is one frozen object (no caller can mutate it for the next)', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    const r = await getSaPayrollStatus(fakeClient(healthy()), 'sa1')
    expect(Object.isFrozen(r)).toBe(true)
  })
  it('a throw anywhere → unavailable', async () => {
    readSaPeriods.mockRejectedValue(new Error('2027 B2'))
    expect(await getSaPayrollStatus(fakeClient(healthy()), 'sa1')).toEqual({ unavailable: true })
  })
})
