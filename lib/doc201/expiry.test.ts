// lib/doc201/expiry.test.ts
import { describe, it, expect } from 'vitest'
import {
  DOC201_DOC_KEYS, DOC201_EXPIRING_WINDOW_DAYS, DOC201_IMPORT_STALE_DAYS,
  classifyExpiry, summarizeChipCounts,
  DOC201_MEDICAL_KEYS, parseDocTypesParam, docTypesScopeLabel, docTypesFileSuffix,
} from './expiry'

const TODAY = '2026-07-23'

describe('classifyExpiry', () => {
  it('yesterday is expired', () => {
    expect(classifyExpiry('2026-07-22', TODAY)).toBe('expired')
  })
  it('today is expiring (due today, not yet lapsed)', () => {
    expect(classifyExpiry('2026-07-23', TODAY)).toBe('expiring')
  })
  it('today+30 is the inclusive window edge', () => {
    expect(classifyExpiry('2026-08-22', TODAY)).toBe('expiring')
  })
  it('today+31 is ok', () => {
    expect(classifyExpiry('2026-08-23', TODAY)).toBe('ok')
  })
  it('far past stays expired (year boundary)', () => {
    expect(classifyExpiry('2023-01-01', TODAY)).toBe('expired')
  })
})

describe('summarizeChipCounts', () => {
  it('counts expired and expiring per guard, ignores ok docs', () => {
    const m = summarizeChipCounts(
      [
        { employeeId: 'g1', expiryDate: '2026-01-01' },  // expired
        { employeeId: 'g1', expiryDate: '2026-08-01' },  // expiring
        { employeeId: 'g1', expiryDate: '2027-01-01' },  // ok
        { employeeId: 'g2', expiryDate: '2026-08-10' },  // expiring
      ],
      TODAY,
    )
    expect(m.get('g1')).toEqual({ expired: 1, expiring: 1 })
    expect(m.get('g2')).toEqual({ expired: 0, expiring: 1 })
  })
  it('guard with only ok docs is absent from the map', () => {
    const m = summarizeChipCounts([{ employeeId: 'g3', expiryDate: '2027-06-01' }], TODAY)
    expect(m.has('g3')).toBe(false)
  })
})

describe('constants', () => {
  it('eight doc keys, stable order', () => {
    expect(DOC201_DOC_KEYS).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray', 'training_sbr',
    ])
  })
  it('window and staleness thresholds', () => {
    expect(DOC201_EXPIRING_WINDOW_DAYS).toBe(30)
    expect(DOC201_IMPORT_STALE_DAYS).toBe(21)
  })
})

describe('parseDocTypesParam', () => {
  it('parses a comma list into canonical DOC201_GRID_KEYS order', () => {
    expect(parseDocTypesParam('chest_xray,medical_cert')).toEqual(['medical_cert', 'chest_xray'])
  })
  it('drops unknown keys, keeps valid ones', () => {
    expect(parseDocTypesParam('nbi_clearance,bogus,lesc')).toEqual(['nbi_clearance', 'lesc'])
  })
  it('dedupes repeats', () => {
    expect(parseDocTypesParam('nbi_clearance,nbi_clearance')).toEqual(['nbi_clearance'])
  })
  it('null/empty/all-invalid → null (no filter)', () => {
    expect(parseDocTypesParam(null)).toBeNull()
    expect(parseDocTypesParam('')).toBeNull()
    expect(parseDocTypesParam('bogus,junk')).toBeNull()
  })
  it('tolerates whitespace around tokens', () => {
    expect(parseDocTypesParam(' medical_cert , chest_xray ')).toEqual(['medical_cert', 'chest_xray'])
  })
})

describe('docTypesScopeLabel / docTypesFileSuffix', () => {
  it('null → null / empty suffix (unfiltered)', () => {
    expect(docTypesScopeLabel(null)).toBeNull()
    expect(docTypesFileSuffix(null)).toBe('')
  })
  it('exact medical preset → medical wording + -medical suffix', () => {
    expect(docTypesScopeLabel([...DOC201_MEDICAL_KEYS])).toBe('Medical documents (APE, Chest PA)')
    expect(docTypesFileSuffix([...DOC201_MEDICAL_KEYS])).toBe('-medical')
  })
  it('any other subset → generic wording + -filtered suffix', () => {
    expect(docTypesScopeLabel(['nbi_clearance', 'lesc'])).toBe('Selected documents (NBI, LESC)')
    expect(docTypesFileSuffix(['nbi_clearance'])).toBe('-filtered')
  })
})
