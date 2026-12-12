import { describe, it, expect } from 'vitest'
import { summarizeCadenceImpact } from '@/lib/training/cadence-preview'

// Fixed "now" = 2026-06-26T00:00:00Z in epoch ms.
const NOW = Date.parse('2026-06-26T00:00:00Z')
const DAY = 24 * 60 * 60 * 1000

describe('summarizeCadenceImpact', () => {
  it('counts distinct affected guards across multiple completions', () => {
    const completions = [
      { employeeId: 'g1', completedAt: '2026-06-20T00:00:00Z' },
      { employeeId: 'g1', completedAt: '2026-01-01T00:00:00Z' },
      { employeeId: 'g2', completedAt: '2026-06-20T00:00:00Z' },
    ]
    const r = summarizeCadenceImpact(completions, { value: 90, unit: 'days' }, NOW)
    expect(r.affectedGuards).toBe(2)
  })

  it('flags a guard overdue when the proposed cadence already elapsed', () => {
    const completedAt = new Date(NOW - 100 * DAY).toISOString()
    const r = summarizeCadenceImpact([{ employeeId: 'g1', completedAt }], { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 0, overdueNow: 1 })
  })

  it('flags a guard due_soon when due within DUE_SOON_DAYS', () => {
    const completedAt = new Date(NOW - 80 * DAY).toISOString()
    const r = summarizeCadenceImpact([{ employeeId: 'g1', completedAt }], { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 1, overdueNow: 0 })
  })

  it('does not flag a guard whose due date is comfortably in the future', () => {
    const completedAt = new Date(NOW - 10 * DAY).toISOString()
    const r = summarizeCadenceImpact([{ employeeId: 'g1', completedAt }], { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 0, overdueNow: 0 })
  })

  it('counts a guard once at the worst state across modules (overdue beats due_soon)', () => {
    const completions = [
      { employeeId: 'g1', completedAt: new Date(NOW - 100 * DAY).toISOString() }, // dueAt = NOW - 10d → overdue
      { employeeId: 'g1', completedAt: new Date(NOW - 80 * DAY).toISOString() },  // dueAt = NOW + 10d → due_soon
    ]
    const r = summarizeCadenceImpact(completions, { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 0, overdueNow: 1 })
  })

  it("treats a 'never' proposal (null) as: guards affected, none ever due", () => {
    const completions = [
      { employeeId: 'g1', completedAt: new Date(NOW - 100 * DAY).toISOString() },
      { employeeId: 'g2', completedAt: new Date(NOW - 5 * DAY).toISOString() },
    ]
    const r = summarizeCadenceImpact(completions, null, NOW)
    expect(r).toEqual({ affectedGuards: 2, dueNow: 0, overdueNow: 0 })
  })

  it('returns zeros for an empty cohort', () => {
    expect(summarizeCadenceImpact([], { value: 30, unit: 'days' }, NOW)).toEqual({ affectedGuards: 0, dueNow: 0, overdueNow: 0 })
  })
})
