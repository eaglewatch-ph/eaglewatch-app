import { describe, it, expect } from 'vitest'
import { summarizeRecert, overdueGuardSummaries } from '@/lib/training/recert-summary'

// Fixed "now": 2026-06-21T00:00:00Z
const NOW = Date.parse('2026-06-21T00:00:00Z')

describe('summarizeRecert', () => {
  it('empty input → null date, none, zero counts', () => {
    expect(summarizeRecert([], NOW)).toEqual({
      latestCertAt: null, worstState: 'none', overdueCount: 0, dueSoonCount: 0, recurringTotal: 0,
    })
  })

  it('latestCertAt spans recurring AND non-recurring cycles', () => {
    const s = summarizeRecert([
      { completedAt: '2026-01-01T00:00:00Z', intervalValue: null, intervalUnit: null },   // non-recurring, newest
      { completedAt: '2025-06-01T00:00:00Z', intervalValue: 12, intervalUnit: 'months' }, // recurring, older
    ], NOW)
    expect(s.latestCertAt).toBe('2026-01-01T00:00:00Z')
    expect(s.recurringTotal).toBe(1)
  })

  it('worstState picks the worst across recurring modules (overdue > due_soon > up_to_date)', () => {
    const s = summarizeRecert([
      { completedAt: '2024-01-01T00:00:00Z', intervalValue: 12, intervalUnit: 'months' }, // due 2025-01 → overdue
      { completedAt: '2026-06-08T00:00:00Z', intervalValue: 14, intervalUnit: 'days' },   // due 2026-06-22 → due_soon (1 day away)
      { completedAt: '2026-06-01T00:00:00Z', intervalValue: 12, intervalUnit: 'months' }, // due 2027-06 → up_to_date
    ], NOW)
    expect(s.worstState).toBe('overdue')
    expect(s.overdueCount).toBe(1)
    expect(s.dueSoonCount).toBe(1)
    expect(s.recurringTotal).toBe(3)
  })

  it('non-recurring cycles never affect worstState or counts', () => {
    const s = summarizeRecert([
      { completedAt: '2020-01-01T00:00:00Z', intervalValue: null, intervalUnit: null },
    ], NOW)
    expect(s.worstState).toBe('none')
    expect(s.overdueCount).toBe(0)
    expect(s.recurringTotal).toBe(0)
    expect(s.latestCertAt).toBe('2020-01-01T00:00:00Z')
  })
})

describe('overdueGuardSummaries', () => {
  const base = { fullName: 'X', detachmentId: 'd1' }
  it('groups overdue modules per guard, oldest due retained, counts overdue only', () => {
    const out = overdueGuardSummaries([
      { employeeId: 'g1', ...base, completedAt: '2024-01-01T00:00:00Z', intervalValue: 12, intervalUnit: 'months' }, // due 2025-01 overdue
      { employeeId: 'g1', ...base, completedAt: '2023-01-01T00:00:00Z', intervalValue: 12, intervalUnit: 'months' }, // due 2024-01 overdue (older)
      { employeeId: 'g1', ...base, completedAt: '2026-06-01T00:00:00Z', intervalValue: 12, intervalUnit: 'months' }, // up_to_date → ignored
      { employeeId: 'g2', fullName: 'Y', detachmentId: 'd2', completedAt: '2024-01-01T00:00:00Z', intervalValue: 6, intervalUnit: 'months' },
    ], NOW)
    const g1 = out.find((g) => g.employeeId === 'g1')!
    expect(g1.overdueModules).toBe(2)
    expect(g1.oldestDueAt).toBe('2024-01-01T00:00:00.000Z')
    expect(out).toHaveLength(2)
  })

  it('rows with null interval are skipped', () => {
    expect(overdueGuardSummaries([
      { employeeId: 'g1', ...base, completedAt: '2020-01-01T00:00:00Z', intervalValue: null, intervalUnit: null },
    ], NOW)).toEqual([])
  })
})
