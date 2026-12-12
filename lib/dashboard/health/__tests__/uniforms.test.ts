// lib/dashboard/health/__tests__/uniforms.test.ts
import { describe, it, expect } from 'vitest'
import { buildUniformStats, isUniformOverdue } from '../cards/uniforms'
import { UNIFORM_OVERDUE_DAYS } from '../helpers'

describe('isUniformOverdue', () => {
  const today = '2026-06-10'

  it('false when returned_at is set', () => {
    expect(isUniformOverdue({ issued_at: '2026-04-01', returned_at: '2026-05-01' }, today)).toBe(false)
  })
  it('false when issued_at is null', () => {
    expect(isUniformOverdue({ issued_at: null, returned_at: null }, today)).toBe(false)
  })
  it('false when outstanding but within UNIFORM_OVERDUE_DAYS', () => {
    expect(isUniformOverdue({ issued_at: '2026-06-01', returned_at: null }, today)).toBe(false)
  })
  it(`true when outstanding and > ${UNIFORM_OVERDUE_DAYS} days since issued_at`, () => {
    expect(isUniformOverdue({ issued_at: '2026-04-01', returned_at: null }, today)).toBe(true)
  })
  it('false when exactly at threshold (not strictly over)', () => {
    // issued_at 30 days ago = not overdue (> threshold, not >=)
    const issued = '2026-05-11' // 30 days before 2026-06-10
    expect(isUniformOverdue({ issued_at: issued, returned_at: null }, today)).toBe(false)
  })
})

describe('buildUniformStats', () => {
  const today = '2026-06-10'

  const rows = [
    // issued within 90d, outstanding, overdue
    { id: '1', employee_id: 'e1', item_name: 'Shirt', item_category: 'uniform',
      quantity: 2, unit_value: 500, issued_at: '2026-03-20', returned_at: null },
    // issued within 90d, outstanding, not overdue
    { id: '2', employee_id: 'e2', item_name: 'Pants', item_category: 'uniform',
      quantity: 1, unit_value: 300, issued_at: '2026-06-01', returned_at: null },
    // issued within 90d, returned
    { id: '3', employee_id: 'e3', item_name: 'Belt', item_category: 'accessories',
      quantity: 1, unit_value: 100, issued_at: '2026-04-15', returned_at: '2026-05-10' },
    // issued MORE than 90d ago — should NOT count in issuedLast90d
    { id: '4', employee_id: 'e4', item_name: 'Cap', item_category: 'uniform',
      quantity: 1, unit_value: 200, issued_at: '2026-01-01', returned_at: null },
  ]

  it('issuedLast90d counts only rows issued within 90 days', () => {
    const { issuedLast90d } = buildUniformStats(rows, today)
    expect(issuedLast90d).toBe(3) // rows 1, 2, 3
  })
  it('outstanding counts rows with returned_at IS NULL (all time)', () => {
    const { outstanding } = buildUniformStats(rows, today)
    expect(outstanding).toBe(3) // rows 1, 2, 4
  })
  it('outstandingValue = sum of quantity × unit_value for outstanding rows', () => {
    const { outstandingValue } = buildUniformStats(rows, today)
    // row 1: 2×500=1000, row 2: 1×300=300, row 4: 1×200=200 → 1500
    expect(outstandingValue).toBe(1500)
  })
  it('recentItems = 5 most recent sorted by issued_at DESC', () => {
    const { recentItems } = buildUniformStats(rows, today)
    expect(recentItems.length).toBeLessThanOrEqual(5)
    // Most recent first
    expect(recentItems[0].issued_at >= recentItems[recentItems.length - 1].issued_at).toBe(true)
  })
  it('marks overdue items correctly', () => {
    const { recentItems } = buildUniformStats(rows, today)
    const row1 = recentItems.find(r => r.id === '1')
    const row2 = recentItems.find(r => r.id === '2')
    expect(row1?.isOverdue).toBe(true)  // outstanding + >30d
    expect(row2?.isOverdue).toBe(false) // outstanding but recent
  })
  it('overdueTotal counts ALL outstanding overdue rows, not just recentItems', () => {
    const { overdueTotal } = buildUniformStats(rows, today)
    expect(overdueTotal).toBe(2) // rows 1 and 4
  })
})
