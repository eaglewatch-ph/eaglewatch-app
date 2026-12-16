import { describe, it, expect } from 'vitest'
import { excelSerialToISODate, normalizeName, parseDoc201FileDate, inspectDoc201FileDate, DOC201_DOC_KEYS } from './types'

describe('excelSerialToISODate', () => {
  it('converts known serials to date-only ISO (no timezone drift)', () => {
    expect(excelSerialToISODate(46243)).toBe('2026-08-09')
    expect(excelSerialToISODate(46180)).toBe('2026-06-07')
    expect(excelSerialToISODate(44583)).toBe('2022-01-22')
    expect(excelSerialToISODate(42626)).toBe('2016-09-13')
  })
  it('returns null for blank / non-positive / non-finite input', () => {
    expect(excelSerialToISODate(0)).toBeNull()
    expect(excelSerialToISODate(-5)).toBeNull()
    expect(excelSerialToISODate(NaN)).toBeNull()
    // @ts-expect-error runtime guard
    expect(excelSerialToISODate(null)).toBeNull()
    // @ts-expect-error runtime guard
    expect(excelSerialToISODate('46243')).toBeNull()
  })
})

describe('normalizeName', () => {
  it('lowercases, trims, collapses internal whitespace', () => {
    expect(normalizeName('  Zuvogu,   Tilera  G. ')).toBe('zuvogu, tilera g.')
    expect(normalizeName('LEZUNO, FOBATI T.')).toBe('lezuno, fobati t.')
  })
  it('returns empty string for null/blank', () => {
    expect(normalizeName(null)).toBe('')
    expect(normalizeName('   ')).toBe('')
  })
})

describe('inspectDoc201FileDate', () => {
  it('returns the date for a real day and no invalid digits', () => {
    expect(inspectDoc201FileDate('guard_masterlist_201expiration_20260716.xls')).toEqual({ date: '2026-07-16', invalidDigits: null })
    expect(inspectDoc201FileDate('list_20280229.xls')).toEqual({ date: '2028-02-29', invalidDigits: null })
  })
  it('flags an impossible calendar day, formatted as text', () => {
    expect(inspectDoc201FileDate('list_20260931.xls')).toEqual({ date: null, invalidDigits: '2026-09-31' })
    expect(inspectDoc201FileDate('list_20260229.xls')).toEqual({ date: null, invalidDigits: '2026-02-29' })
    expect(inspectDoc201FileDate('list_20261131.xls')).toEqual({ date: null, invalidDigits: '2026-11-31' })
  })
  it('leaves everything else on the plain no-date path', () => {
    for (const name of ['batch12345678.xlsx', 'x20261350.xls', 'x19991301.xls', 'x20260732.xls', 'x20260015.xls', '201list-1721145600.xlsx', '201list.xlsx']) {
      expect(inspectDoc201FileDate(name)).toEqual({ date: null, invalidDigits: null })
    }
  })
})

describe('parseDoc201FileDate', () => {
  it('extracts a valid YYYYMMDD token from the real filename', () => {
    expect(parseDoc201FileDate('guard_masterlist_201expiration_20260716.xls')).toBe('2026-07-16')
  })
  it('rejects a longer digit run (unix timestamp) rather than slicing it', () => {
    expect(parseDoc201FileDate('201list-1721145600.xlsx')).toBeNull()
  })
  it('rejects an 8-digit run that is not a plausible date', () => {
    expect(parseDoc201FileDate('batch12345678.xlsx')).toBeNull() // year 1234
    expect(parseDoc201FileDate('x20261301.xls')).toBeNull() // month 13
    expect(parseDoc201FileDate('x20260732.xls')).toBeNull() // day 32
  })
  it('rejects an impossible calendar day instead of staging or rolling it over', () => {
    expect(parseDoc201FileDate('list_20260931.xls')).toBeNull() // Sep has 30 days
    expect(parseDoc201FileDate('list_20260229.xls')).toBeNull() // 2026 is not a leap year
    expect(parseDoc201FileDate('list_20261131.xls')).toBeNull() // not "Dec 1, 2026"
  })
  it('keeps a real leap day', () => {
    expect(parseDoc201FileDate('list_20280229.xls')).toBe('2028-02-29')
  })
  it('returns null when there is no date token', () => {
    expect(parseDoc201FileDate('201list.xlsx')).toBeNull()
  })
})

describe('DOC201_DOC_KEYS', () => {
  it('is the eight imported keys in order', () => {
    expect(DOC201_DOC_KEYS).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray', 'training_sbr',
    ])
  })
})
