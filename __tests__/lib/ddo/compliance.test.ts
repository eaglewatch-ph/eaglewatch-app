import { describe, it, expect } from 'vitest'
import { dayOfMonth, ddoComplianceStatus } from '@/lib/ddo/compliance'

describe('dayOfMonth', () => {
  it('extracts the day from a YYYY-MM-DD string', () => {
    expect(dayOfMonth('2026-06-25')).toBe(25)
    expect(dayOfMonth('2026-06-01')).toBe(1)
    expect(dayOfMonth('2026-12-31')).toBe(31)
  })
})

describe('ddoComplianceStatus', () => {
  it('current when a DDO covers today, regardless of the date', () => {
    expect(ddoComplianceStatus(true, '2026-06-01', 7)).toBe('current')
    expect(ddoComplianceStatus(true, '2026-06-30', 7)).toBe('current')
  })
  it('due when no current DDO and day-of-month <= dueDay (boundary inclusive)', () => {
    expect(ddoComplianceStatus(false, '2026-06-01', 7)).toBe('due')
    expect(ddoComplianceStatus(false, '2026-06-07', 7)).toBe('due')
  })
  it('overdue when no current DDO and day-of-month > dueDay', () => {
    expect(ddoComplianceStatus(false, '2026-06-08', 7)).toBe('overdue')
    expect(ddoComplianceStatus(false, '2026-06-30', 7)).toBe('overdue')
  })
  it('honors a different dueDay', () => {
    expect(ddoComplianceStatus(false, '2026-06-15', 15)).toBe('due')
    expect(ddoComplianceStatus(false, '2026-06-16', 15)).toBe('overdue')
  })
})
