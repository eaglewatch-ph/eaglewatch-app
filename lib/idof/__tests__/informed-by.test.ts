// lib/idof/__tests__/informed-by.test.ts
import { describe, it, expect } from 'vitest'
import { IDOF_INFORMED_BY_EMBED, informedByName } from '../informed-by'

describe('informedByName', () => {
  it('reads the embedded profile name, trimmed', () => {
    expect(informedByName({ informed_by_profile: { full_name: '  Maria Santos ' } })).toBe('Maria Santos')
  })
  it('accepts the array shape some embeds return', () => {
    expect(informedByName({ informed_by_profile: [{ full_name: 'Ron Tito' }] })).toBe('Ron Tito')
  })
  it('is null for a missing, null, empty or blank profile', () => {
    expect(informedByName({})).toBeNull()
    expect(informedByName({ informed_by_profile: null })).toBeNull()
    expect(informedByName({ informed_by_profile: { full_name: null } })).toBeNull()
    expect(informedByName({ informed_by_profile: { full_name: '   ' } })).toBeNull()
    expect(informedByName({ informed_by_profile: [] })).toBeNull()
  })
  it('the embed names the FK column so it cannot go ambiguous', () => {
    expect(IDOF_INFORMED_BY_EMBED).toBe('informed_by_profile:profiles!accounting_informed_by(full_name)')
  })
})
