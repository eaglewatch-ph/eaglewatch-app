import { describe, it, expect } from 'vitest'
import { resolveTenureFilter, filterByTenure, TENURE_FILTER_LABELS } from './tenure-filter'
import { DAYS_PER_YEAR } from './constants'

const row = (days: number | null) => ({ tenureAtExitYears: days == null ? null : days / DAYS_PER_YEAR })

describe('resolveTenureFilter', () => {
  it('accepts both supported buckets', () => {
    expect(resolveTenureFilter('lt90')).toBe('lt90')
    expect(resolveTenureFilter('d90_180')).toBe('d90_180')
  })
  it('degrades an unknown / absent value to no filter rather than an empty table', () => {
    expect(resolveTenureFilter('lt45')).toBeNull()
    expect(resolveTenureFilter('')).toBeNull()
    expect(resolveTenureFilter(null)).toBeNull()
    expect(resolveTenureFilter(undefined)).toBeNull()
  })
  it('has a label for every bucket it accepts', () => {
    expect(TENURE_FILTER_LABELS.lt90).toBe('Under 90 days')
    expect(TENURE_FILTER_LABELS.d90_180).toBe('90–180 days')
  })
})

describe('filterByTenure', () => {
  it('keeps every row when there is no filter', () => {
    const rows = [row(10), row(null), row(900)]
    expect(filterByTenure(rows, null)).toBe(rows)
  })
  it('keeps only dated exits under 90 days', () => {
    const rows = [row(10), row(89), row(90), row(900), row(null)]
    expect(filterByTenure(rows, 'lt90')).toEqual([row(10), row(89)])
  })
  it('keeps only dated exits at 90-179 days', () => {
    const rows = [row(89), row(90), row(179), row(180), row(null)]
    expect(filterByTenure(rows, 'd90_180')).toEqual([row(90), row(179)])
  })
  it('partitions cleanly — no row lands in both buckets', () => {
    const rows = [row(0), row(89), row(90), row(179), row(180), row(900), row(null)]
    const a = filterByTenure(rows, 'lt90')
    const b = filterByTenure(rows, 'd90_180')
    expect(a.filter(r => b.includes(r))).toEqual([])
  })
  it('drops undated exits — the KPI does not count them either', () => {
    expect(filterByTenure([row(null)], 'lt90')).toEqual([])
    expect(filterByTenure([row(null)], 'd90_180')).toEqual([])
  })
})
