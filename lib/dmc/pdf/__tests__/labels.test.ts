import { describe, it, expect } from 'vitest'
import { groupNoText, longDateLabel, monthDayLabel } from '../labels'
import { formatDmcGroupNo } from '@/lib/store-groups/label'

describe('DMC PDF labels', () => {
  it('an ungrouped branch prints a dash for Group No., a grouped one prints its label', () => {
    expect(groupNoText(formatDmcGroupNo(null))).toBe('—')
    expect(groupNoText('')).toBe('—')
    expect(groupNoText('  ')).toBe('—')
    expect(groupNoText(null)).toBe('—')
    expect(groupNoText(formatDmcGroupNo(22, 'Iloilo'))).toBe('22 (Iloilo)')
    expect(groupNoText(7)).toBe('7')
  })
  it('supplement dates read "Sep 19", the period header "Sep 19, 2026"', () => {
    expect(monthDayLabel('2026-09-19')).toBe('Sep 19')
    expect(monthDayLabel('2026-10-01')).toBe('Oct 1')
    expect(longDateLabel('2026-09-16')).toBe('Sep 16, 2026')
    expect(longDateLabel('2026-12-31')).toBe('Dec 31, 2026')
  })
})
