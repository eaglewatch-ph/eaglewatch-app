import { describe, it, expect } from 'vitest'
import {
  digitsOnly, toMobileNsn, isValidPhMobile, normalizePhPhone, isValidPhPhone,
} from './phone'

describe('toMobileNsn / isValidPhMobile', () => {
  it.each([
    ['09171234567', '9171234567'],
    ['+639171234567', '9171234567'],
    ['639171234567', '9171234567'],
    ['9171234567', '9171234567'],
    ['0917 123 4567', '9171234567'],
    ['(0917) 123-4567', '9171234567'],
    ['+63 917 123 4567', '9171234567'],
  ])('normalizes %s → %s', (input, nsn) => {
    expect(toMobileNsn(input)).toBe(nsn)
    expect(isValidPhMobile(input)).toBe(true)
  })
  it.each(['', '0917123', '091712345678', 'abc', '02-8888-0000', '8888000'])(
    'is not a mobile: %s', (input) => {
      expect(toMobileNsn(input)).toBeNull()
      expect(isValidPhMobile(input)).toBe(false)
    })
})

describe('normalizePhPhone', () => {
  it('canonicalizes mobiles to 09XXXXXXXXX', () => {
    expect(normalizePhPhone('+639171234567')).toBe('09171234567')
    expect(normalizePhPhone('9171234567')).toBe('09171234567')
    expect(normalizePhPhone('0917 123 4567')).toBe('09171234567')
  })
  it('leaves landlines trimmed but unmangled', () => {
    expect(normalizePhPhone('  (02) 8888-0000 ')).toBe('(02) 8888-0000')
  })
  it('returns empty string for blank/null', () => {
    expect(normalizePhPhone('')).toBe('')
    expect(normalizePhPhone(null)).toBe('')
  })
})

describe('isValidPhPhone', () => {
  it('blank passes (optional field)', () => {
    expect(isValidPhPhone('')).toBe(true)
    expect(isValidPhPhone('   ')).toBe(true)
    expect(isValidPhPhone(null)).toBe(true)
  })
  it('valid mobiles pass', () => {
    expect(isValidPhPhone('09171234567')).toBe(true)
    expect(isValidPhPhone('+639171234567')).toBe(true)
  })
  it('plausible landlines pass', () => {
    expect(isValidPhPhone('(02) 8888-0000')).toBe(true)
    expect(isValidPhPhone('8888000')).toBe(true)
  })
  it('rejects malformed mobile attempts', () => {
    expect(isValidPhPhone('0917123')).toBe(false)
    expect(isValidPhPhone('0917123456')).toBe(false)
    expect(isValidPhPhone('091712345678')).toBe(false)
  })
  it('rejects garbage', () => {
    expect(isValidPhPhone('abc')).toBe(false)
    expect(isValidPhPhone('123')).toBe(false)
  })
})
