import { describe, it, expect } from 'vitest'
import { aggregateDmc } from '@/lib/dmc/generate'
import type { DmcEntry } from '@/lib/dmc/types'

function entry(p: Partial<DmcEntry> & { guard_id: string; work_date: string }): DmcEntry {
  return {
    detachment_id: 'det1', hours_rendered: null, hours_worked: null,
    status: 'present', is_extension: false, shift: 'DS',
    employees: { guard_code: 'G1', first_name: 'Juan', middle_name: 'D', last_name: 'Cruz', shift: 'DS' },
    ...p,
  } as DmcEntry
}

describe('aggregateDmc — daily PH 8/12 rule (C1)', () => {
  it('≤8h day → REG=r, OT=0', () => {
    const a = aggregateDmc([entry({ guard_id: 'g', work_date: '2026-01-01', hours_rendered: 8 })], ['2026-01-01'])
    expect(a.guards[0]).toMatchObject({ reg: 8, ot: 0, total: 8 })
    expect(a.beyond).toHaveLength(0)
  })
  it('8<r≤12 day → REG=8, OT=r-8', () => {
    const a = aggregateDmc([entry({ guard_id: 'g', work_date: '2026-01-01', hours_rendered: 11 })], ['2026-01-01'])
    expect(a.guards[0]).toMatchObject({ reg: 8, ot: 3, total: 11 })
    expect(a.beyond).toHaveLength(0)
  })
  it('>12h day → REG=8, OT=4, beyond=r-12', () => {
    const a = aggregateDmc([entry({ guard_id: 'g', work_date: '2026-01-01', hours_rendered: 15 })], ['2026-01-01'])
    expect(a.guards[0]).toMatchObject({ reg: 8, ot: 4, total: 15 })
    expect(a.beyond).toEqual([expect.objectContaining({ workDate: '2026-01-01', rendered: 15, excess: 3 })])
  })
  it('sums daily values across the period (not per-period cutoff)', () => {
    const dates = ['2026-01-01', '2026-01-02']
    const a = aggregateDmc([
      entry({ guard_id: 'g', work_date: '2026-01-01', hours_rendered: 8 }),
      entry({ guard_id: 'g', work_date: '2026-01-02', hours_rendered: 8 }),
    ], dates)
    expect(a.guards[0]).toMatchObject({ reg: 16, ot: 0, total: 16 })
    expect(a.beyond).toHaveLength(0)
  })
  it('day_off renders as null (D) and does not add hours', () => {
    const a = aggregateDmc([entry({ guard_id: 'g', work_date: '2026-01-01', status: 'day_off' })], ['2026-01-01'])
    expect(a.guards[0].byDate['2026-01-01']).toBeNull()
    expect(a.guards[0].total).toBe(0)
  })
  it('empty entries → empty aggregate', () => {
    const a = aggregateDmc([], ['2026-01-01'])
    expect(a.guards).toHaveLength(0)
    expect(a.dailyTotals).toEqual({ '2026-01-01': 0 })
  })
})
