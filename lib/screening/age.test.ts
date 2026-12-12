import { describe, it, expect } from 'vitest'
import { ageOnDate } from './age'
describe('ageOnDate', () => {
  it('computes full years as of a reference date', () => {
    expect(ageOnDate('2000-06-14', '2026-06-14')).toBe(26)
  })
  it('does not count a birthday that has not happened yet this year', () => {
    expect(ageOnDate('2000-06-15', '2026-06-14')).toBe(25)
  })
  it('does not count a birthday the day before it arrives', () => {
    expect(ageOnDate('2000-06-14', '2026-06-13')).toBe(25)
  })
  it('returns null for null/empty/invalid input', () => {
    expect(ageOnDate(null, '2026-06-14')).toBeNull()
    expect(ageOnDate('', '2026-06-14')).toBeNull()
    expect(ageOnDate('not-a-date', '2026-06-14')).toBeNull()
  })
})
