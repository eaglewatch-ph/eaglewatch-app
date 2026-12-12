import { describe, it, expect } from 'vitest'
import { feetInchesToCm, cmToFeetInches } from './height'
describe('feetInchesToCm', () => {
  it('converts feet*30.48 + inches*2.54', () => {
    expect(feetInchesToCm(5, 4)).toBeCloseTo(162.56, 2)
    expect(feetInchesToCm(6, 0)).toBeCloseTo(182.88, 2)
    expect(feetInchesToCm(0, 0)).toBe(0)
  })
  it('returns null when feet is null (height unknown)', () => {
    expect(feetInchesToCm(null, 4)).toBeNull()
    expect(feetInchesToCm(null, null)).toBeNull()
  })
  it('treats null inches as 0 when feet is present', () => {
    expect(feetInchesToCm(5, null)).toBeCloseTo(152.4, 2)
  })
})
describe('cmToFeetInches', () => {
  it('round-trips a whole-inch height', () => {
    expect(cmToFeetInches(162.56)).toEqual({ feet: 5, inches: 4 })
    expect(cmToFeetInches(182.88)).toEqual({ feet: 6, inches: 0 })
  })
  it('rounds to the nearest inch and carries 12 inches up to a foot', () => {
    expect(cmToFeetInches(180.5)).toEqual({ feet: 5, inches: 11 })
  })
  it('returns null for null', () => {
    expect(cmToFeetInches(null)).toBeNull()
  })
})
