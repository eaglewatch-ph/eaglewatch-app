import { describe, it, expect } from 'vitest'
import { buildIasVoidWarning } from '@/lib/ias/void-warning'

describe('buildIasVoidWarning', () => {
  it('returns null when the IAS carries no enacted penalty', () => {
    expect(buildIasVoidWarning({ penalty_days: null, suspension_no_days: null, suspension_duration: null, rtb_date: null, action_taken: null })).toBeNull()
    expect(buildIasVoidWarning({ penalty_days: 0, suspension_no_days: 0, suspension_duration: '', rtb_date: null, action_taken: '   ' })).toBeNull()
  })
  it('warns on a suspension (no. of days)', () => {
    const w = buildIasVoidWarning({ penalty_days: null, suspension_no_days: 3, suspension_duration: null, rtb_date: null, action_taken: null })
    expect(w).toMatch(/3-day suspension/i)
    expect(w).toMatch(/employment status/i)
  })
  it('falls back to suspension_duration text when no day count', () => {
    const w = buildIasVoidWarning({ penalty_days: null, suspension_no_days: null, suspension_duration: '1 week', rtb_date: null, action_taken: null })
    expect(w).toMatch(/1 week/i)
  })
  it('warns on penalty days + return-to-duty date', () => {
    const w = buildIasVoidWarning({ penalty_days: 5, suspension_no_days: null, suspension_duration: null, rtb_date: '2026-02-20', action_taken: null })
    expect(w).toMatch(/5-day penalty/i)
    expect(w).toMatch(/2026/)
  })
  it('falls back to a generic note when only action_taken is set', () => {
    const w = buildIasVoidWarning({ penalty_days: null, suspension_no_days: null, suspension_duration: null, rtb_date: null, action_taken: 'Verbal reprimand' })
    expect(w).toMatch(/recorded action/i)
  })
})
