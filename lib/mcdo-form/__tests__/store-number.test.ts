import { describe, expect, it } from 'vitest'
import { normalizeStoreNumber } from '../store-number'

describe('normalizeStoreNumber', () => {
  it('strips leading zeros and treats numbers and strings alike', () => {
    expect(normalizeStoreNumber('00123')).toBe('123')
    expect(normalizeStoreNumber('00123')).toBe(normalizeStoreNumber(123))
  })
  it('keeps digits only', () => {
    expect(normalizeStoreNumber(' #0-12 3 ')).toBe('123')
    expect(normalizeStoreNumber('Store 045')).toBe('45')
  })
  it('returns empty for an all-zero number or no digits', () => {
    expect(normalizeStoreNumber('000')).toBe('')
    expect(normalizeStoreNumber('abc')).toBe('')
    expect(normalizeStoreNumber('')).toBe('')
  })
})
