// salary-release-today / payroll-batches-at-cutoff: the dtr_entries read is restricted to the releasing batches'
// detachments (chunked .in), and the numbers equal the old "read every detachment, filter in JS" result.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
const state: { tables: Record<string, Row[]>; dtrIn: string[][]; empSelect: string[] } = { tables: {}, dtrIn: [], empSelect: [] }

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-15' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      let rows = state.tables[table] ?? []
      let from = 0
      let to = Infinity
      const b: Record<string, unknown> = {}
      b.select = (cols: string) => { if (table === 'employees') state.empSelect.push(cols); return b }
      b.eq = (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return b }
      b.gt = (c: string, v: string) => { rows = rows.filter((r) => (r[c] as string) > v); return b }
      b.gte = (c: string, v: string) => { rows = rows.filter((r) => (r[c] as string) >= v); return b }
      b.lte = (c: string, v: string) => { rows = rows.filter((r) => (r[c] as string) <= v); return b }
      b.in = (c: string, vs: string[]) => {
        if (table === 'dtr_entries' && c === 'detachment_id') state.dtrIn.push(vs)
        rows = rows.filter((r) => vs.includes(r[c] as string))
        return b
      }
      b.not = (c: string, _op: string, v: unknown) => { rows = rows.filter((r) => r[c] !== v); return b }
      b.order = () => b
      b.limit = () => b
      b.range = (a: number, z: number) => { from = a; to = z; return b }
      b.then = (res: (v: unknown) => unknown) =>
        res({ data: rows.slice(from, to === Infinity ? undefined : to + 1), error: null, status: 200 })
      return b
    },
  }),
}))

import { getSalaryReleaseTodayData } from '../salary-release-today'
import { getPayrollBatchesAtCutoffData } from '../payroll-batches-at-cutoff'

beforeEach(() => {
  state.dtrIn = []
  state.empSelect = []
  state.tables = {
    payroll_batches: [{ id: 'b1', batch_number: 1, active: true }, { id: 'b2', batch_number: 2, active: true }],
    payroll_periods: [
      { id: 'p1', period_code: 'P1', start_date: '2026-11-01', end_date: '2026-11-15', batch_id: 'b1', payroll_release_date: '2026-11-15', dmc_submission_date: '2026-11-16', status: 'open' },
    ],
    detachments: [
      { id: 'd1', name: 'Alpha', batch_id: 'b1' },
      { id: 'd2', name: 'Bravo', batch_id: 'b1' },
      { id: 'd9', name: 'Other batch', batch_id: 'b2' },
    ],
    employees: [
      { id: 'e1', detachment_id: 'd1', status: 'on_duty' },
      { id: 'e2', detachment_id: 'd1', status: 'on_duty' },
      { id: 'e3', detachment_id: 'd2', status: 'on_duty' },
    ],
    dtr_entries: [
      { id: 't1', guard_id: 'e1', detachment_id: 'd1', work_date: '2026-11-02', confirmed_at: '2026-11-03' },
      { id: 't2', guard_id: 'e1', detachment_id: 'd1', work_date: '2026-11-03', confirmed_at: null },
      { id: 't3', guard_id: 'e2', detachment_id: 'd1', work_date: '2026-11-03', confirmed_at: '2026-11-04' },
      { id: 't4', guard_id: 'e3', detachment_id: 'd2', work_date: '2026-11-05', confirmed_at: null },
      { id: 't5', guard_id: 'x9', detachment_id: 'd9', work_date: '2026-11-05', confirmed_at: null }, // other batch
      { id: 't6', guard_id: 'e1', detachment_id: 'd1', work_date: '2026-10-20', confirmed_at: null }, // outside the period
    ],
  }
})

describe('getSalaryReleaseTodayData', () => {
  it('counts on-duty and DTR guards per detachment, reading DTR only for the batch detachments', async () => {
    const data = await getSalaryReleaseTodayData()
    expect(data.heroNum).toBe(3)
    const [batch] = data.batches
    expect(batch.guardCount).toBe(3)
    expect(batch.dtrGuardCount).toBe(3)
    expect(batch.detachments.map((d) => [d.name, d.guardCount, d.dtrGuardCount])).toEqual([['Alpha', 2, 2], ['Bravo', 1, 1]])
    expect(state.dtrIn.flat().sort()).toEqual(['d1', 'd2'])
    expect(state.dtrIn.every((c) => c.length <= 50)).toBe(true)
    expect(state.empSelect).toEqual(['detachment_id'])
  })
})

describe('getPayrollBatchesAtCutoffData', () => {
  it('computes the confirmed share from the batch detachments only', async () => {
    state.tables.payroll_periods = [
      { id: 'p1', period_code: 'P1', start_date: '2026-11-01', end_date: '2026-11-15', batch_id: 'b1', payroll_release_date: '2026-11-15', dmc_submission_date: '2026-11-16', status: 'open' },
    ]
    const data = await getPayrollBatchesAtCutoffData()
    expect(data.batches).toHaveLength(1)
    expect(data.batches[0].confirmPct).toBeCloseTo((2 / 4) * 100)
    expect(state.dtrIn.flat().sort()).toEqual(['d1', 'd2'])
  })
})
