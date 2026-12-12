import { describe, it, expect } from 'vitest'
import { isMissingGuardCode } from '../onduty-missing-guard-code'

describe('isMissingGuardCode', () => {
  it('flags a null or undefined code as missing', () => {
    expect(isMissingGuardCode(null)).toBe(true)
    expect(isMissingGuardCode(undefined)).toBe(true)
  })

  it('flags an empty or whitespace-only code as missing', () => {
    expect(isMissingGuardCode('')).toBe(true)
    expect(isMissingGuardCode('   ')).toBe(true)
    expect(isMissingGuardCode('\t')).toBe(true)
  })

  it('does not flag a real guard code', () => {
    expect(isMissingGuardCode('EW-1234')).toBe(false)
    expect(isMissingGuardCode('0001')).toBe(false)
  })

  it('does not flag a code that merely has surrounding whitespace', () => {
    expect(isMissingGuardCode('  EW-1234  ')).toBe(false)
  })
})
