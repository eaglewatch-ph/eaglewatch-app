// __tests__/lib/sa-payroll/periods.test.ts
import { describe, it, expect } from 'vitest'
import { filterSaPeriods, currentSaPeriod, saPeriodEndingWithin, isBiMonthlyStart, saPeriodWindowKey } from '@/lib/sa-payroll/periods'

const p = (id: string, start: string, end: string) => ({ id, period_code: id, start_date: start, end_date: end })

describe('filterSaPeriods', () => {
  it('keeps only bi-monthly (01/16-start) periods and dedupes identical windows', () => {
    const rows = [
      p('a', '2026-06-16', '2026-06-30'),
      p('b', '2026-06-11', '2026-06-24'), // rolling batch — not SA
      p('c', '2026-06-16', '2026-06-30'), // duplicate window (another batch id)
      p('d', '2026-06-01', '2026-06-15'),
    ]
    expect(filterSaPeriods(rows).map((x) => x.id)).toEqual(['a', 'd'])
  })
})

describe('currentSaPeriod', () => {
  const periods = [p('jun2', '2026-06-16', '2026-06-30'), p('jun1', '2026-06-01', '2026-06-15')]
  it('returns the period covering today', () => {
    expect(currentSaPeriod(periods, '2026-06-20')?.id).toBe('jun2')
  })
  it('returns null when no period covers today (gap)', () => {
    expect(currentSaPeriod(periods, '2026-07-05')).toBeNull()
  })
})

describe('saPeriodEndingWithin', () => {
  const periods = [p('jun2', '2026-06-16', '2026-06-30'), p('jun1', '2026-06-01', '2026-06-15')]
  it('finds the period that ended inside the lookback window', () => {
    expect(saPeriodEndingWithin(periods, '2026-07-01', 3)?.id).toBe('jun2')
  })
  it('picks the MOST RECENT ended period when several fall in the window', () => {
    expect(saPeriodEndingWithin([...periods, p('junX', '2026-06-14', '2026-06-28')], '2026-07-01', 30)?.id).toBe('jun2')
  })
  it('excludes periods still running (end >= today) and older than the window', () => {
    expect(saPeriodEndingWithin(periods, '2026-06-20', 3)).toBeNull()   // jun2 still open, jun1 ended 5d ago
    expect(saPeriodEndingWithin(periods, '2026-08-15', 3)).toBeNull()   // all too old
  })
})

describe('isBiMonthlyStart', () => {
  it('is true only for a start day of 01 or 16', () => {
    expect(isBiMonthlyStart('2026-06-01')).toBe(true)
    expect(isBiMonthlyStart('2026-06-16')).toBe(true)
    expect(isBiMonthlyStart('2026-06-11')).toBe(false)
    expect(isBiMonthlyStart('2026-06-15')).toBe(false)
    expect(isBiMonthlyStart('2026-01-10')).toBe(false) // month "01" must not match, only the DAY
  })
})

describe('saPeriodWindowKey', () => {
  it('is start|end, so batch twins (same dates, different id) share a key', () => {
    expect(saPeriodWindowKey({ start_date: '2026-06-16', end_date: '2026-06-30' })).toBe('2026-06-16|2026-06-30')
    expect(saPeriodWindowKey(p('a', '2026-06-16', '2026-06-30'))).toBe(saPeriodWindowKey(p('b', '2026-06-16', '2026-06-30')))
    expect(saPeriodWindowKey({ start_date: '2026-06-16', end_date: '2026-06-30' })).not.toBe(saPeriodWindowKey({ start_date: '2026-06-16', end_date: '2026-06-29' }))
  })
})
