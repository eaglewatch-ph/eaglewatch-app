import { describe, it, expect } from 'vitest'
import { splitIdofLines, visibleFillRateYears, isEmptyFillRateYear } from '../manhours-collapse'
import type { IdofEntry } from '@/types/master-lists'

const line = (id: string, end: string | null, start = '2024-01-01') =>
  ({ id, start_date: start, end_date: end }) as unknown as IdofEntry

describe('splitIdofLines', () => {
  const TODAY = '2026-10-14'
  it('keeps open-ended, future-ending and future-starting lines current; moves past-ended ones out', () => {
    const rows = [line('open', null), line('ends-today', TODAY), line('future', null, '2027-01-01'),
      line('old-a', '2025-03-31'), line('old-b', '2026-10-13')]
    const r = splitIdofLines(rows, TODAY)
    expect(r.current.map((e) => e.id)).toEqual(['open', 'ends-today', 'future'])
    expect(r.ended.map((e) => e.id)).toEqual(['old-a', 'old-b'])
    expect(r.latestEndedOn).toBe('2026-10-13')
  })
  it('keeps the incoming (newest-first) order inside each bucket and reports no latest date when none ended', () => {
    const r = splitIdofLines([line('b', null), line('a', null)], TODAY)
    expect(r.current.map((e) => e.id)).toEqual(['b', 'a'])
    expect(r.ended).toEqual([])
    expect(r.latestEndedOn).toBeNull()
  })
})

describe('visibleFillRateYears', () => {
  it('hides empty years but always shows the current and the selected year, newest first', () => {
    expect(visibleFillRateYears({ candidates: [2026, 2025, 2024], withData: new Set([2025]), current: 2026, selected: 2026 }))
      .toEqual([2026, 2025])
    expect(visibleFillRateYears({ candidates: [2026, 2025, 2024], withData: new Set(), current: 2026, selected: 2024 }))
      .toEqual([2026, 2024])
  })
  it('a selected year outside the candidates is still offered', () => {
    expect(visibleFillRateYears({ candidates: [2026], withData: new Set(), current: 2026, selected: 2022 })).toEqual([2026, 2022])
  })
})

describe('isEmptyFillRateYear', () => {
  it('is empty with no rows, or when every day is 0 required and 0 actual', () => {
    expect(isEmptyFillRateYear([])).toBe(true)
    expect(isEmptyFillRateYear([{ dateIso: '2026-01-01', required: 0, actual: 0 }])).toBe(true)
  })
  it('is NOT empty when anyone was required or present (a red year is information)', () => {
    expect(isEmptyFillRateYear([{ dateIso: '2026-01-01', required: 3, actual: 0 }])).toBe(false)
    expect(isEmptyFillRateYear([{ dateIso: '2026-01-01', required: 0, actual: 2 }])).toBe(false)
  })
})
