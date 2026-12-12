import { describe, it, expect, vi } from 'vitest'
import { coachingRange, COACHING_WINDOW_DAYS, isEmptyCoaching, categoryRows, monthLabel, trendRows } from '../coaching-view'
import { diffDaysPHT } from '@/lib/datetime/pht'

describe('coachingRange', () => {
  it('covers the last 365 PHT days including today, with an exclusive end the day after', () => {
    const r = coachingRange('2026-10-08')
    expect(r.toExclusive).toBe('2026-10-09')
    expect(diffDaysPHT(r.from, r.toExclusive)).toBe(COACHING_WINDOW_DAYS)
    expect(diffDaysPHT(r.from, r.toExclusive)).toBeLessThanOrEqual(400)   // the action's cap
  })
})
describe('isEmptyCoaching', () => {
  it('empty ONLY when categories, trend and pairs are all empty', () => {
    expect(isEmptyCoaching({ categories: {}, monthlyTrend: [], pairs: [] })).toBe(true)
    expect(isEmptyCoaching({ categories: { grammar: 1 }, monthlyTrend: [], pairs: [] })).toBe(false)
    expect(isEmptyCoaching({ categories: {}, monthlyTrend: [{ month: '2026-09', checked: 1, proposed: 0 }], pairs: [] })).toBe(false)
    expect(isEmptyCoaching({ categories: {}, monthlyTrend: [], pairs: [{ original: 'a', suggested: 'b' }] })).toBe(false)
  })
})
describe('categoryRows', () => {
  it('human labels, biggest first, ties by label; an unknown key keeps its raw name', () => {
    expect(categoryRows({ spelling: 2, taglish_translation: 5, grammar: 2, mystery: 1 })).toEqual([
      { label: 'Taglish → English', count: 5 }, { label: 'Grammar', count: 2 }, { label: 'Spelling', count: 2 }, { label: 'mystery', count: 1 },
    ])
  })
})
describe('monthLabel / trendRows', () => {
  it('labels the month ("Oct 2026") and formats it with an explicit Asia/Manila zone (asserted on the call, not inferred from the output)', () => {
    const spy = vi.spyOn(Date.prototype, 'toLocaleDateString')
    expect(monthLabel('2026-10')).toBe('Oct 2026')
    expect(monthLabel('2026-01')).toBe('Jan 2026')
    expect(spy).toHaveBeenCalledWith('en-PH', expect.objectContaining({ timeZone: 'Asia/Manila' }))
    spy.mockRestore()
  })
  it('counts below 5 checked, percentage from 5, oldest month first as given', () => {
    expect(trendRows([{ month: '2026-08', checked: 3, proposed: 1 }, { month: '2026-09', checked: 10, proposed: 4 }])).toEqual([
      { month: '2026-08', label: 'Aug 2026', checked: 3, proposed: 1, cell: '1 of 3' },
      { month: '2026-09', label: 'Sep 2026', checked: 10, proposed: 4, cell: '40.0\u00a0%' },
    ])
  })
})
