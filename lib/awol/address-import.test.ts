// lib/awol/address-import.test.ts
import { describe, it, expect } from 'vitest'
import { parseAddressImport, extractImportKeys, type AddressImportCandidate } from './address-import'

const cands: AddressImportCandidate[] = [
  { id: 'e1', guard_code: 'GC-001', full_name: 'JUAN DELA CRUZ',
    address_street: null, address_barangay: null, address_city: null, address_postal_code: null },
  { id: 'e2', guard_code: 'GC-002', full_name: 'PEDRO SANTOS',
    address_street: '12 Rizal St', address_barangay: 'Poblacion', address_city: 'Makati', address_postal_code: '1210' },
  { id: 'e3', guard_code: 'GC-003', full_name: 'AMBIG NAME',
    address_street: null, address_barangay: null, address_city: null, address_postal_code: null },
  { id: 'e4', guard_code: 'GC-004', full_name: 'AMBIG NAME',
    address_street: null, address_barangay: null, address_city: null, address_postal_code: null },
]

describe('parseAddressImport', () => {
  it('matches by guard_code and builds a patch from non-empty cells only', () => {
    const csv = 'guard_code,address_street,address_barangay,address_city,address_postal_code\nGC-001,1 Main St,,Quezon City,'
    const r = parseAddressImport(csv, cands)
    expect(r.matched).toHaveLength(1)
    const m = r.matched[0]
    expect(m.employeeId).toBe('e1')
    expect(m.matchedBy).toBe('guard_code')
    // blank barangay + postal cells are ABSENT from the patch (decision #2)
    expect(m.patch).toEqual({ address_street: '1 Main St', address_city: 'Quezon City' })
    expect(m.changes).toEqual({
      address_street: { from: null, to: '1 Main St' },
      address_city:   { from: null, to: 'Quezon City' },
    })
    expect(m.noChange).toBe(false)
    expect(m.stillNotMailable).toBe(false) // street+city now present
  })

  it('falls back to full_name (case-insensitive) when guard_code is blank', () => {
    const csv = 'guard_code,full_name,address_street,address_city\n, juan dela cruz ,1 Main St,QC'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.employeeId).toBe('e1')
    expect(r.matched[0]?.matchedBy).toBe('full_name')
  })

  it('falls back to full_name when the code resolves to no employee (reapplied guard, stale code)', () => {
    const csv = 'guard_code,full_name,address_street,address_city\nOLD-999,JUAN DELA CRUZ,1 Main St,QC'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.employeeId).toBe('e1')
    expect(r.matched[0]?.matchedBy).toBe('full_name')
    expect(r.unmatched).toEqual([])
  })

  it('never puts guard_code in the patch even when a code column is present', () => {
    const csv = 'guard_code,full_name,address_street,address_city\nOLD-999,JUAN DELA CRUZ,1 Main St,QC'
    const r = parseAddressImport(csv, cands)
    expect(Object.keys(r.matched[0]!.patch)).not.toContain('guard_code')
  })

  it('flags ambiguous name matches', () => {
    const csv = 'full_name,address_street,address_city\nAMBIG NAME,1 Main St,QC'
    const r = parseAddressImport(csv, cands)
    expect(r.matched).toEqual([])
    expect(r.ambiguous).toEqual([{ key: 'AMBIG NAME', count: 2 }])
  })

  it('flags unmatched rows (no code hit, no name hit)', () => {
    const csv = 'guard_code,full_name,address_street,address_city\nZZ-000,GHOST GUARD,1 Main St,QC'
    const r = parseAddressImport(csv, cands)
    expect(r.unmatched).toEqual([{ key: 'ZZ-000 / GHOST GUARD' }])
  })

  it('accepts short header aliases (street/barangay/city/postal_code)', () => {
    const csv = 'guard_code,street,barangay,city,postal_code\nGC-001,1 Main St,Bagong Pag-asa,QC,1105'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.patch).toEqual({
      address_street: '1 Main St', address_barangay: 'Bagong Pag-asa',
      address_city: 'QC', address_postal_code: '1105',
    })
  })

  it('flags noChange when every patch value equals the current DB value', () => {
    const csv = 'guard_code,address_street,address_city\nGC-002,12 Rizal St,Makati'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.noChange).toBe(true)
    expect(r.matched[0]?.changes).toEqual({})
  })

  it('flags stillNotMailable when street+city are still missing after the patch', () => {
    const csv = 'guard_code,address_barangay\nGC-001,Poblacion'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.stillNotMailable).toBe(true)
  })

  it('duplicate rows for the same guard: last row wins, flagged duplicate', () => {
    const csv = 'guard_code,address_street,address_city\nGC-001,First St,QC\nGC-001,Second St,Manila'
    const r = parseAddressImport(csv, cands)
    expect(r.matched).toHaveLength(1)
    expect(r.matched[0]?.patch.address_street).toBe('Second St')
    expect(r.matched[0]?.duplicate).toBe(true)
  })

  it('rows with no usable key column are invalid', () => {
    const csv = 'guard_code,full_name,address_street,address_city\n,,1 Main St,QC'
    const r = parseAddressImport(csv, cands)
    expect(r.invalid[0]?.error).toMatch(/guard_code|full_name/i)
  })

  it('rows with a key but no address values are invalid', () => {
    const csv = 'guard_code,address_street,address_city\nGC-001,,'
    const r = parseAddressImport(csv, cands)
    expect(r.matched).toEqual([])
    expect(r.invalid[0]?.error).toMatch(/no address/i)
  })

  it('ignores extra columns (detachment, tier, case_state from the export round-trip)', () => {
    const csv = 'guard_code,full_name,address_street,address_barangay,address_city,address_postal_code,detachment,case_state,tier\nGC-001,JUAN DELA CRUZ,1 Main St,,QC,,McDo Ayala,review,blank'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.patch).toEqual({ address_street: '1 Main St', address_city: 'QC' })
  })

  it('rejects a header row carrying both a canonical column and its alias for the same field', () => {
    const csv = 'guard_code,address_city,city\nGC-001,Makati,QC'
    const r = parseAddressImport(csv, cands)
    expect(r.matched).toEqual([])
    expect(r.invalid).toHaveLength(1)
    expect(r.invalid[0]?.error).toMatch(/duplicate/i)
    const keys = extractImportKeys(csv)
    expect('error' in keys).toBe(true)
  })

  it('preserves RFC4180 quoted commas in address text', () => {
    const csv = 'guard_code,address_street,address_city\nGC-001,"Blk 5, Lot 2, Phase 3",Caloocan'
    const r = parseAddressImport(csv, cands)
    expect(r.matched[0]?.patch).toEqual({
      address_street: 'Blk 5, Lot 2, Phase 3',
      address_city: 'Caloocan',
    })
  })
})

describe('extractImportKeys', () => {
  it('returns trimmed code/name pairs per data row', () => {
    const csv = 'guard_code,full_name,address_street\n GC-001 , JUAN DELA CRUZ ,1 Main St\n,PEDRO SANTOS,2 Side St'
    const r = extractImportKeys(csv)
    expect(r).toEqual({ rows: [
      { code: 'GC-001', name: 'JUAN DELA CRUZ' },
      { code: '', name: 'PEDRO SANTOS' },
    ] })
  })

  it('errors when no recognizable address column exists', () => {
    const csv = 'foo,bar\n1,2'
    const r = extractImportKeys(csv)
    expect('error' in r).toBe(true)
  })
})
