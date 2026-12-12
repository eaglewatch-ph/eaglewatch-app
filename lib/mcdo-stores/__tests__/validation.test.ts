import { describe, it, expect } from 'vitest'
import { isValidEmail } from '../validation'

describe('isValidEmail', () => {
  it('accepts well-formed addresses', () => {
    expect(isValidEmail('zhovek.quvrath+synthetic@mcd.com.ph')).toBe(true)
    expect(isValidEmail('khiquilt.wyetvom+synthetic@ph.mcd.com')).toBe(true)
  })
  it('rejects the 3 malformed address shapes seen in the org chart', () => {
    expect(isValidEmail('vruquem.khotvik+synthetic@mcd.com,ph')).toBe(false) // comma
    expect(isValidEmail('Jxokvozz Wyuquizh+synthetic@mcd.com.ph')).toBe(false) // space
    expect(isValidEmail('tvazyok .zhuthem+synthetic@mcd.com.ph')).toBe(false)  // space
  })
  it('rejects empties and obvious garbage', () => {
    expect(isValidEmail('')).toBe(false)
    expect(isValidEmail('nope')).toBe(false)
    expect(isValidEmail('a@b')).toBe(false)
  })
})
