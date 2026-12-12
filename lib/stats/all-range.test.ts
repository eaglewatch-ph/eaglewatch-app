import { describe, it, expect } from 'vitest'
import { earliestPhtDate, compareHasNoPriorData, periodChangePatch, searchForAction } from './all-range'
import { autoGroupBy } from '@/lib/ci-stats/params'
import { previousWindow as ciPrev } from '@/lib/ci-stats/params'
import { previousWindow as uirPrev } from '@/lib/uir-stats/params'

describe('earliestPhtDate', () => {
  it('takes the earliest of the stamps as a PHT calendar date', () => {
    expect(earliestPhtDate(['2026-05-05T10:00:00+00:00', '2026-04-29T09:00:00+00:00'], '2026-11-06')).toBe('2026-04-29')
  })
  it('converts to PHT: 17:00 UTC is already the next day in Manila', () => {
    expect(earliestPhtDate(['2026-04-28T17:00:00Z'], '2026-11-06')).toBe('2026-04-29')
  })
  it('ignores null, empty and unparseable stamps', () => {
    expect(earliestPhtDate([null, undefined, '', 'junk', '2026-05-05T00:00:00Z'], '2026-11-06')).toBe('2026-05-05')
  })
  it('is null with nothing usable, or when the earliest is after today (not a range)', () => {
    expect(earliestPhtDate([], '2026-11-06')).toBeNull()
    expect(earliestPhtDate([null, 'junk'], '2026-11-06')).toBeNull()
    expect(earliestPhtDate(['2026-12-01T00:00:00Z'], '2026-11-06')).toBeNull()
  })
})

describe('compareHasNoPriorData', () => {
  it('an All range (from = earliest) has nothing before it', () => {
    expect(compareHasNoPriorData('2026-04-29', '2026-04-29')).toBe(true)
  })
  it('a range starting before the earliest record has nothing before it either', () => {
    expect(compareHasNoPriorData('2026-04-01', '2026-04-29')).toBe(true)
  })
  it('a range starting after the earliest record has a prior window that can hold data', () => {
    expect(compareHasNoPriorData('2026-04-30', '2026-04-29')).toBe(false)
    expect(compareHasNoPriorData('2026-08-09', '2026-04-29')).toBe(false)
  })
  it('an unknown earliest never claims there is no prior data', () => {
    expect(compareHasNoPriorData('2026-04-29', null)).toBe(false)
    expect(compareHasNoPriorData('2026-04-29', undefined)).toBe(false)
  })
  it('agrees with previousWindow of both stats pages: its end is the day before from', () => {
    for (const prev of [ciPrev, uirPrev]) {
      const w = prev('2026-04-29', '2026-11-06')
      expect(compareHasNoPriorData('2026-04-29', '2026-04-29')).toBe(w.to < '2026-04-29')
      expect(w.to).toBe('2026-04-28')
    }
  })
})

describe('periodChangePatch', () => {
  const ctx = { allStart: '2026-04-29', today: '2026-11-06' }
  it('an empty pair is an empty patch: the existing reset to the default range', () => {
    expect(periodChangePatch('', '', ctx, autoGroupBy)).toEqual({})
    expect(periodChangePatch('2026-04-29', '', ctx, autoGroupBy)).toEqual({})
  })
  it('the All range re-picks the grouping: 192 days is months, not one bar per day', () => {
    expect(periodChangePatch('2026-04-29', '2026-11-06', ctx, autoGroupBy)).toEqual({ from: '2026-04-29', to: '2026-11-06', by: 'month' })
  })
  it('a short All range groups by day or week as the auto rule says', () => {
    expect(periodChangePatch('2026-10-20', '2026-11-06', { allStart: '2026-10-20', today: '2026-11-06' }, autoGroupBy).by).toBe('day')
  })
  it('any other range keeps the grouping the user has (no by in the patch)', () => {
    expect(periodChangePatch('2026-08-08', '2026-11-06', ctx, autoGroupBy)).toEqual({ from: '2026-08-08', to: '2026-11-06' })
    expect(periodChangePatch('2026-04-29', '2026-11-01', ctx, autoGroupBy)).toEqual({ from: '2026-04-29', to: '2026-11-01' })
  })
  it('no allStart: nothing is the All range', () => {
    expect(periodChangePatch('2026-04-29', '2026-11-06', { allStart: null, today: '2026-11-06' }, autoGroupBy)).toEqual({ from: '2026-04-29', to: '2026-11-06' })
  })
})

describe('periodChangePatch: implicit grouping follows the range', () => {
  const ctx = { allStart: '2026-04-29', today: '2026-11-06' }
  const allRange = { from: '2026-04-29', to: '2026-11-06', by: 'month' as const }
  it('All then 7d: the grouping that All implied is re-picked for the week', () => {
    expect(periodChangePatch('2026-10-30', '2026-11-06', { ...ctx, current: allRange }, autoGroupBy)).toEqual({ from: '2026-10-30', to: '2026-11-06', by: 'day' })
  })
  it('a range change with an implicit grouping re-picks it (30d -> 90d goes daily -> weekly)', () => {
    const cur = { from: '2026-10-07', to: '2026-11-06', by: 'day' as const }
    expect(periodChangePatch('2026-08-08', '2026-11-06', { ...ctx, current: cur }, autoGroupBy)).toEqual({ from: '2026-08-08', to: '2026-11-06', by: 'week' })
  })
  it('an explicit grouping (differs from the auto pick of the current range) is kept', () => {
    const cur = { from: '2026-10-30', to: '2026-11-06', by: 'month' as const }
    expect(periodChangePatch('2026-10-07', '2026-11-06', { ...ctx, current: cur }, autoGroupBy)).toEqual({ from: '2026-10-07', to: '2026-11-06' })
  })
  it('without the current params nothing changes (callers that do not pass them)', () => {
    expect(periodChangePatch('2026-10-30', '2026-11-06', ctx, autoGroupBy)).toEqual({ from: '2026-10-30', to: '2026-11-06' })
  })
  it('an empty pair still resets', () => {
    expect(periodChangePatch('', '', { ...ctx, current: allRange }, autoGroupBy)).toEqual({})
  })
})

describe('searchForAction', () => {
  it('drops cmp when the window before from ends before the earliest record', () => {
    expect(searchForAction('from=2026-04-29&to=2026-11-06&cmp=1&by=month', '2026-04-29', '2026-04-29')).toBe('from=2026-04-29&to=2026-11-06&by=month')
  })
  it('keeps cmp when there is earlier data', () => {
    const q = 'from=2026-10-07&to=2026-11-06&cmp=1'
    expect(searchForAction(q, '2026-10-07', '2026-04-29')).toBe(q)
  })
  it('keeps cmp when the earliest record is unknown', () => {
    const q = 'from=2026-04-29&to=2026-11-06&cmp=1'
    expect(searchForAction(q, '2026-04-29', null)).toBe(q)
    expect(searchForAction(q, '2026-04-29', undefined)).toBe(q)
  })
  it('returns the search untouched when it has no cmp', () => {
    expect(searchForAction('from=2026-04-29', '2026-04-29', '2026-04-29')).toBe('from=2026-04-29')
  })
})
