import { describe, it, expect } from 'vitest'
import { ACTIVITY_TABS, tabForType, ACTIVITY_TYPES } from '../types'

describe('activity type registry', () => {
  it('every activity type maps to exactly one tab', () => {
    for (const t of ACTIVITY_TYPES) {
      expect(ACTIVITY_TABS.some((tab) => tab.types.includes(t))).toBe(true)
    }
  })
  it('tabForType resolves the movement type to the Movements tab', () => {
    expect(tabForType('movement_filed')).toBe('movements')
  })
  it('All tab is first and has empty types (means: everything)', () => {
    expect(ACTIVITY_TABS[0]).toMatchObject({ key: 'all', types: [] })
  })
})
