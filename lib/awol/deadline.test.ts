import { describe, it, expect } from 'vitest'
import { approvalDeadline } from './deadline'

describe('approvalDeadline', () => {
  it('normal week: Monday → same-week Friday', () => {
    // 2026-06-08 is a Monday; Friday = 2026-06-12
    expect(approvalDeadline('2026-06-08')).toBe('2026-06-12')
  })

  it('month-boundary week: Monday straddles a month boundary', () => {
    // 2026-06-29 is a Monday; Friday = 2026-07-03 (crosses June→July)
    expect(approvalDeadline('2026-06-29')).toBe('2026-07-03')
  })

  it('year-boundary week: Monday straddles a year boundary', () => {
    // 2025-12-29 is a Monday; Friday = 2026-01-02 (crosses Dec→Jan)
    expect(approvalDeadline('2025-12-29')).toBe('2026-01-02')
  })
})
