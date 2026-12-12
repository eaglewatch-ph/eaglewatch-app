import { describe, it, expect } from 'vitest'
import { getRequiredRelievers, getNetAuthorized } from '@/lib/master-lists'

describe('getRequiredRelievers', () => {
  it('calculates 4:1 ratio correctly', () => {
    expect(getRequiredRelievers(8, '4:1')).toBe(2)
  })
  it('calculates 5:1 ratio correctly', () => {
    expect(getRequiredRelievers(10, '5:1')).toBe(2)
  })
  it('calculates 6:1 ratio correctly', () => {
    expect(getRequiredRelievers(12, '6:1')).toBe(2)
  })
  it('rounds up fractional relievers', () => {
    expect(getRequiredRelievers(7, '5:1')).toBe(2) // 7/5 = 1.4 → ceil = 2
  })
  it('returns 0 for 0 guards', () => {
    expect(getRequiredRelievers(0, '5:1')).toBe(0)
  })
})

describe('getNetAuthorized', () => {
  it('subtracts reduction from authorized', () => {
    expect(getNetAuthorized(10, 2)).toBe(8)
  })
  it('never returns below 0', () => {
    expect(getNetAuthorized(2, 5)).toBe(0)
  })
})
