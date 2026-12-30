import { describe, it, expect } from 'vitest'
import { aggregateDmc, dmcShiftSections } from '@/lib/dmc/generate'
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

describe('dmcShiftSections — Day and Night on the printed chart (#508)', () => {
  const dates = ['2026-01-01', '2026-01-02', '2026-01-03']

  it('a guard who worked both shifts gets one row per section, each with that shift\'s hours only', () => {
    const a = aggregateDmc([
      entry({ guard_id: 'g', work_date: '2026-01-01', shift: 'DS', hours_rendered: 12 }),
      entry({ guard_id: 'g', work_date: '2026-01-02', shift: 'NS', hours_rendered: 10 }),
      entry({ guard_id: 'g', work_date: '2026-01-03', status: 'day_off' }),
    ], dates)
    expect(a.guards[0]).toMatchObject({ shift: 'DS/NS', total: 22 })

    const [day, night] = dmcShiftSections(a.guards, dates)
    expect([day.shift, night.shift]).toEqual(['DS', 'NS'])
    expect(day.rows[0]).toMatchObject({ byDate: { '2026-01-01': 12, '2026-01-03': null }, reg: 8, ot: 4, total: 12 })
    expect(night.rows[0]).toMatchObject({ byDate: { '2026-01-02': 10, '2026-01-03': null }, reg: 8, ot: 2, total: 10 })
    expect(day.total + night.total).toBe(a.guards[0].total)
    for (const d of dates) expect(day.dailyTotals[d] + night.dailyTotals[d]).toBe(a.dailyTotals[d])
  })

  it('a site that worked one shift stays one list, even with a day-off row marked for the other shift', () => {
    const a = aggregateDmc([
      entry({ guard_id: 'g1', work_date: '2026-01-01', shift: 'NS', status: 'day_off' }),
      entry({ guard_id: 'g2', work_date: '2026-01-01', hours_rendered: 8 }),
    ], dates)
    const sections = dmcShiftSections(a.guards, dates)
    expect(sections).toHaveLength(1)
    expect(sections[0].shift).toBeNull()
    expect(sections[0].rows.map((r) => r.shift)).toEqual(['NS', 'DS'])
  })

  it('worked hours with no shift on the duty record or the guard keep the chart one list, never counted as Day', () => {
    const employees = { guard_code: 'G2', first_name: 'Pedro', middle_name: null, last_name: 'Reyes', shift: null }
    const a = aggregateDmc([
      entry({ guard_id: 'g1', work_date: '2026-01-01', shift: 'DS', hours_rendered: 12 }),
      entry({ guard_id: 'g2', work_date: '2026-01-01', shift: 'NS', hours_rendered: 12, employees }),
      entry({ guard_id: 'g2', work_date: '2026-01-02', shift: null, hours_rendered: 8, employees }),
      // A marked row later on the same date must not absorb the unmarked hours into its shift.
      entry({ guard_id: 'g2', work_date: '2026-01-03', shift: null, hours_rendered: 8, employees }),
      entry({ guard_id: 'g2', work_date: '2026-01-03', shift: 'NS', hours_rendered: 2, is_extension: true, employees }),
    ], dates)

    const sections = dmcShiftSections(a.guards, dates)
    expect(sections.map((x) => x.shift)).toEqual([null])
    expect(sections[0]).toMatchObject({ reg: 32, ot: 10, total: 42 })
    expect(a.guards.find((g) => g.guardId === 'g2')).toMatchObject({
      shift: 'NS', shiftByDate: { '2026-01-01': 'NS', '2026-01-02': null, '2026-01-03': null },
    })
  })

  it.each([
    ['unrecorded row first', [null, 'NS']],
    ['NS row first', ['NS', null]],
  ])('labels a guard by the recorded shift when that date also has an unrecorded row (%s)', (_order, shifts) => {
    const employees = { guard_code: 'G2', first_name: 'Pedro', middle_name: null, last_name: 'Reyes', shift: null }
    const a = aggregateDmc(shifts.map((shift) =>
      entry({ guard_id: 'g', work_date: '2026-01-01', shift, hours_rendered: shift === 'NS' ? 2 : 8, is_extension: shift === 'NS', employees }),
    ), dates)

    // Catches the recorded row overwriting the unrecorded one, which would split the date's hours into a shift.
    expect(a.guards[0].shiftByDate?.['2026-01-01']).toBeNull()
    const sections = dmcShiftSections(a.guards, dates)
    expect(sections.map((x) => x.shift)).toEqual([null])
    expect(sections[0].rows[0]).toMatchObject({ shift: 'NS', total: 10 })
  })
})
