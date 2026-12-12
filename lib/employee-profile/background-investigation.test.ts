import { describe, it, expect } from 'vitest'
import { clearanceCompleteness, parseCharacterReferences, type ClearanceRow } from './background-investigation'

const full: ClearanceRow = {
  nbi_clearance_date: '2026-01-01', police_clearance_date: '2026-01-02',
  barangay_clearance_date: '2026-01-03', drug_test_date: '2026-01-04',
  neighborhood_check_done: true,
}

describe('clearanceCompleteness', () => {
  it('counts all five when present', () => {
    expect(clearanceCompleteness(full)).toEqual({ done: 5, total: 5, missing: [] })
  })
  it('lists missing items', () => {
    const r = clearanceCompleteness({ ...full, police_clearance_date: null, neighborhood_check_done: false })
    expect(r.done).toBe(3)
    expect(r.missing).toEqual(['Police', 'Neighborhood'])
  })
})

describe('parseCharacterReferences', () => {
  it('parses pipe-delimited lines into objects', () => {
    expect(parseCharacterReferences('Ana Cruz | Former supervisor | 0917...\nBoy Reyes|Neighbor|')).toEqual([
      { name: 'Ana Cruz', relationship: 'Former supervisor', contact: '0917...' },
      { name: 'Boy Reyes', relationship: 'Neighbor', contact: '' },
    ])
  })
  it('skips blank lines and returns [] for empty input', () => {
    expect(parseCharacterReferences('\n  \n')).toEqual([])
    expect(parseCharacterReferences('')).toEqual([])
  })
})
