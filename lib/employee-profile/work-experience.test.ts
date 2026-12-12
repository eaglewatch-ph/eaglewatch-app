// lib/employee-profile/work-experience.test.ts
import { describe, it, expect } from 'vitest'
import { totalSecurityMonths, formatTenure, type WorkExperienceTenureRow } from './work-experience'

const rows: WorkExperienceTenureRow[] = [
  { start_date: '2018-01-01', end_date: '2020-01-01', is_security_related: true },  // 24 mo
  { start_date: '2020-06-01', end_date: '2021-00-01' as string, is_security_related: false }, // excluded
  { start_date: '2021-01-01', end_date: null, is_security_related: true },          // open → to nowISO
]

describe('totalSecurityMonths', () => {
  it('sums whole months for security-related rows, excluding non-security', () => {
    expect(totalSecurityMonths(
      [{ start_date: '2018-01-01', end_date: '2020-01-01', is_security_related: true },
       { start_date: '2019-01-01', end_date: '2020-01-01', is_security_related: false }],
      '2024-01-01',
    )).toBe(24)
  })
  it('uses nowISO for an open (null end) security row', () => {
    expect(totalSecurityMonths(
      [{ start_date: '2021-01-01', end_date: null, is_security_related: true }],
      '2023-01-01',
    )).toBe(24)
  })
  it('skips rows with a null start_date', () => {
    expect(totalSecurityMonths(
      [{ start_date: null, end_date: '2020-01-01', is_security_related: true }],
      '2024-01-01',
    )).toBe(0)
  })
  it('returns 0 for an empty list', () => {
    expect(totalSecurityMonths([], '2024-01-01')).toBe(0)
  })
})

describe('formatTenure', () => {
  it('formats months as "Y yr M mo"', () => {
    expect(formatTenure(0)).toBe('0 mo')
    expect(formatTenure(5)).toBe('5 mo')
    expect(formatTenure(12)).toBe('1 yr')
    expect(formatTenure(30)).toBe('2 yr 6 mo')
  })
})
