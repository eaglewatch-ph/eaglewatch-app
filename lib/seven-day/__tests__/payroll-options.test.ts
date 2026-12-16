import { describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ calls: 0, periods: [] as { id: string; batch_id: string; period_code: string; start_date: string; end_date: string }[] }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [{ id: 'd1', batch_id: 'b1' }] }))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectInChunksStrict: async (_ids: string[], _q: unknown) => {
    // first read = the batches, second = the periods
    return (m.calls++ % 2 === 0) ? [{ id: 'b1', batch_number: 3 }] : m.periods
  },
}))
vi.mock('@/lib/ui/failure-text', () => ({ loadFailedText: (w: string) => `Could not load ${w}` }))
vi.mock('@/lib/pdf/error-response', () => ({ isNextControlFlowError: () => false }))

import { loadPayrollPickerOptions } from '../payroll-options'

describe('loadPayrollPickerOptions', () => {
  // failure caught: a following year of stored future periods (24 half-months) filling the picker's 24 slots, so the current and past periods cannot be chosen
  it('lists the current and past periods even when a year of future periods exists', async () => {
    m.calls = 0
    m.periods = []
    for (let i = 0; i < 24; i++) {
      const month = String((i >> 1) + 1).padStart(2, '0')
      m.periods.push({ id: `f${i}`, batch_id: 'b1', period_code: `FUT-${i}`, start_date: `2028-${month}-${i % 2 ? '16' : '01'}`, end_date: `2028-${month}-${i % 2 ? '28' : '15'}` })
    }
    m.periods.push({ id: 'cur', batch_id: 'b1', period_code: 'CUR', start_date: '2027-03-01', end_date: '2027-03-15' })
    const r = await loadPayrollPickerOptions('mcdonalds', '2027-03-10')
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data[0].periods.map((p) => p.id)).toEqual(['cur'])
  })
})
