import { describe, expect, it } from 'vitest'
import { singleSidedCorrections, type PeriodEdit } from '../supervisor-periods'

const edit = (id: number, was: [string | null, string | null], now: [string | null, string | null]): PeriodEdit => ({
  id, employee_id: 'emp-1', detachment_id: 'site-a', detachment_name: 'Site A', merged_away: false,
  expected: { started_on: was[0], ended_on: was[1] }, started_on: now[0], ended_on: now[1],
})

// correct_position_periods moves a shared boundary on both periods at once: sent twice, the second row answers `stale`.
describe('singleSidedCorrections', () => {
  it('sends a boundary moved on both periods once', () => {
    const out = singleSidedCorrections([
      edit(1, ['2025-01-01', '2025-06-01'], ['2025-01-01', '2025-07-01']),
      edit(2, ['2025-06-01', null], ['2025-07-01', null]),
    ])
    expect(out.rows).toEqual([
      { id: 1, expected: { started_on: '2025-01-01', ended_on: '2025-06-01' }, started_on: '2025-01-01', ended_on: '2025-07-01' },
    ])
    expect(out.coveredBy).toEqual({ 2: 1 })
  })

  it('keeps a later row that changes something else, expecting the moved date, also when it comes first in time', () => {
    const out = singleSidedCorrections([
      edit(2, ['2025-06-01', '2025-09-01'], ['2025-07-01', '2025-09-01']),
      edit(1, ['2025-01-01', '2025-06-01'], ['2025-02-01', '2025-07-01']),
    ])
    expect(out.rows[1]).toEqual(
      { id: 1, expected: { started_on: '2025-01-01', ended_on: '2025-07-01' }, started_on: '2025-02-01', ended_on: '2025-07-01' })
    expect(out.coveredBy).toEqual({})
  })
})
