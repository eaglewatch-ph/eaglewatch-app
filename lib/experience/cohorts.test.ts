// lib/experience/cohorts.test.ts
import { describe, expect, it } from 'vitest'
import { newHireShare, cohortChartRows, type HireCohort } from './cohorts'
import type { GuardFact } from './types'

const fact = (os: string | null): GuardFact =>
  ({ id: Math.random().toString(), det: null, st: 'on_duty', ew: 0, out: 0, hs: os, os, lx: null })

describe('newHireShare', () => {
  it('counts open-stint starts in the current PHT year over known starts', () => {
    const facts = [fact('2026-01-15'), fact('2026-07-01'), fact('2024-03-03'), fact(null)]
    expect(newHireShare(facts, '2026-08-05')).toEqual({ pct: (2 / 3) * 100, hires: 2, known: 3, unknown: 1 })
  })
  it('returns 0 pct when nothing is known', () => {
    expect(newHireShare([fact(null)], '2026-08-05')).toEqual({ pct: 0, hires: 0, known: 0, unknown: 1 })
  })
})

describe('cohortChartRows', () => {
  const rows: HireCohort[] = [
    { hire_year: 2010, total: 50, still_active: 5 },
    { hire_year: 2014, total: 100, still_active: 10 },
    { hire_year: 2025, total: 200, still_active: 80 },
    { hire_year: 2026, total: 100, still_active: 71 },
  ]
  it('keeps the trailing N years and buckets the older tail', () => {
    const out = cohortChartRows(rows, '2026-08-05', 12)
    // window = 2015..2026 -> 2010+2014 bucket together
    expect(out[0]).toEqual({ label: '≤2014', pct: 10, total: 150, active: 15 })
    expect(out.at(-1)).toEqual({ label: '2026', pct: 71, total: 100, active: 71 })
    expect(out).toHaveLength(3)
  })
  it('omits the bucket when there is no older tail', () => {
    const out = cohortChartRows(rows.slice(2), '2026-08-05', 12)
    expect(out.map(r => r.label)).toEqual(['2025', '2026'])
  })
  it('rounds pct to one decimal', () => {
    const out = cohortChartRows([{ hire_year: 2026, total: 3, still_active: 1 }], '2026-08-05', 12)
    expect(out[0].pct).toBe(33.3)
  })
})
