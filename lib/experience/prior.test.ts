// lib/experience/prior.test.ts
import { describe, it, expect } from 'vitest'
import { isCountable, outsideDaysFromRows, type PriorEmploymentRow } from './prior'

function row(over: Partial<PriorEmploymentRow>): PriorEmploymentRow {
  return {
    id: 'x',
    employer_name: 'Acme Security',
    position: null,
    start_date: null,
    end_date: null,
    is_security_role: true,
    notes: null,
    ...over,
  }
}

describe('isCountable', () => {
  it('true only when both dates present and ordered', () => {
    expect(isCountable(row({ start_date: '2020-01-01', end_date: '2021-01-01' }))).toBe(true)
    expect(isCountable(row({ start_date: '2020-01-01', end_date: null }))).toBe(false)
    expect(isCountable(row({ start_date: null, end_date: '2021-01-01' }))).toBe(false)
    expect(isCountable(row({ start_date: null, end_date: null }))).toBe(false)
    // Reversed dates never count (DB CHECK blocks them, but stay defensive)
    expect(isCountable(row({ start_date: '2021-01-01', end_date: '2020-01-01' }))).toBe(false)
  })
})

describe('outsideDaysFromRows', () => {
  it('sums a single complete row', () => {
    // 2020-01-01 → 2021-01-01 = 366 days (2020 is a leap year)
    expect(outsideDaysFromRows([row({ start_date: '2020-01-01', end_date: '2021-01-01' })])).toBe(366)
  })

  it('ignores incomplete rows', () => {
    expect(outsideDaysFromRows([
      row({ start_date: '2020-01-01', end_date: null }),
      row({ start_date: null, end_date: '2021-01-01' }),
    ])).toBe(0)
  })

  it('merges overlapping rows before summing (no double count)', () => {
    // [2020-01-01, 2020-07-01] + [2020-06-01, 2021-01-01] => merged [2020-01-01, 2021-01-01] = 366
    expect(outsideDaysFromRows([
      row({ start_date: '2020-01-01', end_date: '2020-07-01' }),
      row({ start_date: '2020-06-01', end_date: '2021-01-01' }),
    ])).toBe(366)
  })

  it('sums disjoint rows independently', () => {
    // 2018-01-01→2018-01-31 (30) + 2020-01-01→2020-01-31 (30) = 60
    expect(outsideDaysFromRows([
      row({ start_date: '2018-01-01', end_date: '2018-01-31' }),
      row({ start_date: '2020-01-01', end_date: '2020-01-31' }),
    ])).toBe(60)
  })

  it('empty input → 0', () => {
    expect(outsideDaysFromRows([])).toBe(0)
  })
})
