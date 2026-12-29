import { describe, it, expect } from 'vitest'
import { splitGuardsByShift } from '../shift-sections'
import type { DmcDayCell, DmcGuardRow } from '@/lib/dmc/cell-types'

const DATES = ['2026-06-01', '2026-06-02', '2026-06-03']
const [D1, D2, D3] = DATES

const cell = (shift: 'DS' | 'NS' | null, hours: number | null, status = 'present') =>
  ({ shift, hours, status }) as unknown as DmcDayCell
const guard = (guardId: string, days: DmcGuardRow['days'], totalHours: number): DmcGuardRow =>
  ({ guardId, guardName: guardId, days, totalHours })
const byKey = (guards: DmcGuardRow[]) => Object.fromEntries(splitGuardsByShift(guards, DATES).map((s) => [s.key, s]))
const ids = (section: { rows: { guard: DmcGuardRow }[] }) => section.rows.map((r) => r.guard.guardId)

describe('splitGuardsByShift', () => {
  it('counts a rotating guard\'s hours once: the sections add up to the site total, with the right daily totals', () => {
    const guards = [
      guard('rotating', { [D1]: cell('DS', 11.5), [D2]: cell('NS', 12), [D3]: cell(null, 4.25) }, 27.75),
      guard('steady', { [D1]: cell('DS', 12), [D2]: cell('DS', 8.1), [D3]: null }, 20.1),
    ]
    const { DS, NS, none } = byKey(guards)
    expect(DS.totalHours + NS.totalHours + none.totalHours).toBeCloseTo(47.85, 2)
    expect(DS.dailyHours).toEqual({ [D1]: 23.5, [D2]: 8.1, [D3]: 0 })
    expect(NS.dailyHours).toEqual({ [D1]: 0, [D2]: 12, [D3]: 0 })
    expect(none.dailyHours).toEqual({ [D1]: 0, [D2]: 0, [D3]: 4.25 })
    expect(DS.rows.map((r) => r.totalHours)).toEqual([11.5, 20.1])
    expect(NS.rows[0].otherShift).toEqual({ [D1]: 'DS', [D3]: 'none' })
    // Incoming (A-Z) order is kept.
    expect(ids(DS)).toEqual(['rotating', 'steady'])
  })

  it('never drops a guard who only has day-offs, or was just added and has no days', () => {
    const { DS, NS, none } = byKey([
      guard('off-only', { [D1]: cell(null, null, 'day_off'), [D2]: cell('DS', null, 'leave') }, 0),
      guard('just-added', { [D1]: null, [D2]: null, [D3]: null }, 0),
    ])
    expect(ids(none)).toEqual(['off-only', 'just-added'])
    expect(DS.rows).toEqual([])
    expect(NS.rows).toEqual([])
  })

  it('ignores the stale hours and shift on a day-off / absent row', () => {
    const { DS, NS, none } = byKey([
      guard('g', { [D1]: cell('DS', 12), [D2]: cell('NS', 12, 'day_off'), [D3]: cell('DS', 12, 'absent') }, 12),
    ])
    expect(DS.totalHours).toBe(12)
    expect(DS.dailyHours).toEqual({ [D1]: 12, [D2]: 0, [D3]: 0 })
    expect(DS.rows[0].otherShift).toEqual({})
    expect(NS.rows).toEqual([])
    expect(none.rows).toEqual([])
  })
})
