import { describe, test, expect } from 'vitest'
import {
  classifyAllowanceStatus,
  rollupDetachmentStatus,
  type AllowanceStatus,
} from '@/lib/allowance/status-rule'

describe('classifyAllowanceStatus', () => {
  test('null standard → gray (cannot compute %)', () => {
    expect(classifyAllowanceStatus(0, null)).toBe('gray')
    expect(classifyAllowanceStatus(500, null)).toBe('gray')
  })

  test('null excess → gray', () => {
    expect(classifyAllowanceStatus(null, 4000)).toBe('gray')
  })

  test('zero standard → gray (can\'t divide)', () => {
    expect(classifyAllowanceStatus(100, 0)).toBe('gray')
  })

  test('|excess/standard| ≤ 5% → green', () => {
    expect(classifyAllowanceStatus(0, 4000)).toBe('green')
    expect(classifyAllowanceStatus(200, 4000)).toBe('green')   // 5%
    expect(classifyAllowanceStatus(-200, 4000)).toBe('green')  // -5%
    expect(classifyAllowanceStatus(199, 4000)).toBe('green')
  })

  test('5% < |excess/standard| ≤ 25% → yellow', () => {
    expect(classifyAllowanceStatus(201, 4000)).toBe('yellow')   // 5.025%
    expect(classifyAllowanceStatus(1000, 4000)).toBe('yellow')  // 25%
    expect(classifyAllowanceStatus(-1000, 4000)).toBe('yellow') // -25%
  })

  test('|excess/standard| > 25% → red', () => {
    expect(classifyAllowanceStatus(1001, 4000)).toBe('red')     // 25.025%
    expect(classifyAllowanceStatus(-2000, 4000)).toBe('red')    // -50%
    expect(classifyAllowanceStatus(5000, 4000)).toBe('red')     // 125%
  })
})

describe('rollupDetachmentStatus', () => {
  test('empty list → gray (no supervisors to grade)', () => {
    expect(rollupDetachmentStatus([])).toBe('gray')
  })

  test('all green → green', () => {
    expect(rollupDetachmentStatus(['green', 'green', 'green'])).toBe('green')
  })

  test('any red → red (worst-wins)', () => {
    expect(rollupDetachmentStatus(['green', 'yellow', 'red'])).toBe('red')
    expect(rollupDetachmentStatus(['red', 'gray'])).toBe('red')
  })

  test('any yellow but no red → yellow', () => {
    expect(rollupDetachmentStatus(['green', 'yellow', 'green'])).toBe('yellow')
    expect(rollupDetachmentStatus(['gray', 'yellow'])).toBe('yellow')
  })

  test('only gray + green → green (gray rows do not bring it down)', () => {
    expect(rollupDetachmentStatus(['green', 'gray', 'green'])).toBe('green')
  })

  test('only gray → gray', () => {
    expect(rollupDetachmentStatus(['gray', 'gray'])).toBe('gray')
  })

  test('type check', () => {
    const s: AllowanceStatus = 'green'
    expect(s).toBe('green')
  })
})
