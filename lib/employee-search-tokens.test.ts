import { describe, it, expect } from 'vitest'
import { tokenizeEmployeeSearch, tokenizeEmployeeSearchRaw, escapeIlike } from './employee-search-tokens'

describe('tokenizeEmployeeSearchRaw', () => {
  it('splits on whitespace and strips PostgREST or() specials including * and "', () => {
    expect(tokenizeEmployeeSearchRaw('Digu, Zufono (C.)')).toEqual(['Digu', 'Zufono', 'C.'])
    expect(tokenizeEmployeeSearchRaw('a*b "c d"')).toEqual(['a', 'b', 'c', 'd'])
    expect(tokenizeEmployeeSearchRaw('*"')).toEqual([])
  })
  it('drops rank prefixes (case-insensitive) but keeps real words', () => {
    expect(tokenizeEmployeeSearchRaw('SG Cruz so Santos')).toEqual(['Cruz', 'Santos'])
    expect(tokenizeEmployeeSearchRaw('SG')).toEqual([])
  })
  it('keeps raw text unescaped, including OLD_123 and %', () => {
    expect(tokenizeEmployeeSearchRaw('OLD_123 50%')).toEqual(['OLD_123', '50%'])
  })
})

describe('escapeIlike', () => {
  it('escapes backslash, percent and underscore', () => {
    expect(escapeIlike('OLD_123')).toBe('OLD\\_123')
    expect(escapeIlike('50%')).toBe('50\\%')
    expect(escapeIlike('a\\b')).toBe('a\\\\b')
  })
})

describe('tokenizeEmployeeSearch (legacy escaped shape)', () => {
  it('keeps escaping % and _ for existing callers and strips * and "', () => {
    expect(tokenizeEmployeeSearch('OLD_123 "x*"')).toEqual(['OLD\\_123', 'x'])
  })
})
