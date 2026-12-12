// lib/idof/__tests__/yearly-summary.test.ts
import { describe, it, expect } from 'vitest'
import { buildYearlySummary, type YearlyInput } from '../yearly-summary'

function inp(over: Partial<YearlyInput>): YearlyInput {
  return {
    entryId: 'x', detachmentId: 'd', site: 'Site', client: 'ClientA',
    requestType: 'increase', postType: 'permanent', startDate: '2024-02-01',
    grid: { ds: [2, 2, 2, 2, 2, 2, 2], ns: [0, 0, 0, 0, 0, 0, 0] },
    ...over,
  }
}

describe('buildYearlySummary', () => {
  it('splits increases/decreases, computes net, running totals, and per-client rollup', () => {
    const rows: YearlyInput[] = [
      inp({ entryId: 'a', site: 'Alpha', client: 'ClientA', requestType: 'increase', startDate: '2024-01-10', grid: { ds: [3, 3, 3, 3, 3, 3, 3], ns: [0, 0, 0, 0, 0, 0, 0] } }),
      inp({ entryId: 'b', site: 'Bravo', client: 'ClientB', requestType: 'decrease', startDate: '2024-02-15', grid: { ds: [1, 1, 1, 1, 1, 1, 1], ns: [0, 0, 0, 0, 0, 0, 0] } }),
      inp({ entryId: 'c', site: 'Alpha', client: 'ClientA', requestType: 'increase', startDate: '2024-03-20', grid: { ds: [2, 2, 2, 2, 2, 2, 2], ns: [0, 0, 0, 0, 0, 0, 0] } }),
    ]
    const s = buildYearlySummary(rows, { year: 2024, includeTemporary: false })
    expect(s.increases.map((r) => r.entryId)).toEqual(['a', 'c'])
    expect(s.decreases.map((r) => r.entryId)).toEqual(['b'])
    expect(s.totalIncrease).toBe(5)
    expect(s.totalDecrease).toBe(1)
    expect(s.netChange).toBe(4)
    expect(s.running.map((r) => r.cumulative)).toEqual([3, 2, 4])
    const a = s.byClient.find((c) => c.client === 'ClientA')!
    expect(a.increases).toBe(5)
    expect(a.decreases).toBe(0)
    expect(a.net).toBe(5)
    const b = s.byClient.find((c) => c.client === 'ClientB')!
    expect(b.net).toBe(-1)
  })

  it('excludes temporary rows by default, includes them when asked', () => {
    const rows: YearlyInput[] = [
      inp({ entryId: 'p', requestType: 'increase', postType: 'permanent', grid: { ds: [1, 1, 1, 1, 1, 1, 1], ns: [0, 0, 0, 0, 0, 0, 0] } }),
      inp({ entryId: 't', requestType: 'increase', postType: 'temporary', grid: { ds: [5, 5, 5, 5, 5, 5, 5], ns: [0, 0, 0, 0, 0, 0, 0] } }),
    ]
    expect(buildYearlySummary(rows, { year: 2024, includeTemporary: false }).totalIncrease).toBe(1)
    expect(buildYearlySummary(rows, { year: 2024, includeTemporary: true }).totalIncrease).toBe(6)
  })

  it('only counts rows whose start_date is in the requested year', () => {
    const rows: YearlyInput[] = [
      inp({ entryId: 'in', startDate: '2024-06-01' }),
      inp({ entryId: 'out', startDate: '2023-12-31' }),
    ]
    const s = buildYearlySummary(rows, { year: 2024, includeTemporary: false })
    expect(s.increases.map((r) => r.entryId)).toEqual(['in'])
  })

  it('handles an empty year', () => {
    const s = buildYearlySummary([], { year: 2024, includeTemporary: false })
    expect(s).toMatchObject({ totalIncrease: 0, totalDecrease: 0, netChange: 0 })
    expect(s.increases).toEqual([])
    expect(s.byClient).toEqual([])
  })
})
