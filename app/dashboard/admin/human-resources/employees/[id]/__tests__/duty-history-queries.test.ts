import { describe, it, expect, vi } from 'vitest'

// A fake PostgREST: honours .limit() and .range() on one list of day rows, like the real service does for a single request.
const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      let lim: number | null = null
      let range: [number, number] | null = null
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'gte', 'lte', 'in', 'order']) chain[m] = () => chain
      chain.limit = (n: number) => { lim = n; return chain }
      chain.range = (a: number, b: number) => { range = [a, b]; return chain }
      chain.then = (ok: (v: unknown) => unknown) => {
        const all = table === 'dtr_entries' ? state.rows : []
        const data = range ? all.slice(range[0], range[1] + 1) : lim !== null ? all.slice(0, lim) : all
        return Promise.resolve({ data, error: null, status: 200 }).then(ok)
      }
      return chain
    },
  })),
}))

import { loadDutyHistory } from '../duty-history/queries'

// Failure caught: the year's day rows were read with .limit(400), so a guard with two entries on some days (more than 400 rows in
// the year) lost the LAST days of the year from the heatmap and the period summary.
describe('loadDutyHistory', () => {
  it('keeps the last day of a year that has more than 400 day rows', async () => {
    const days: string[] = []
    for (let d = 0; d < 365; d++) days.push(new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10))
    // the first 60 days carry two entries each: 425 rows in all
    const dayList = [...days, ...days.slice(0, 60)].sort()
    state.rows = dayList.map((work_date) => ({ work_date, status: 'present', is_undertime: false, detachment: null }))
    expect(state.rows.length).toBeGreaterThan(400)
    const { perDay } = await loadDutyHistory('g1', 2025)
    expect(perDay.some((d) => d.date === '2025-12-31')).toBe(true)
  })
})
