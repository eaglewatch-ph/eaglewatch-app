import { describe, it, expect } from 'vitest'
import { latestReleaseDate, uniformSummary, type UniformReleaseRow } from './uniform-releases'

describe('latestReleaseDate', () => {
  it('returns null for an empty list', () => {
    expect(latestReleaseDate([])).toBeNull()
  })
  it('returns the max issued_at (mirrors the DB trigger)', () => {
    expect(latestReleaseDate([
      { issued_at: '2026-01-10' }, { issued_at: '2026-03-05' }, { issued_at: '2026-02-01' },
    ])).toBe('2026-03-05')
  })
  it('ignores null issued_at values', () => {
    expect(latestReleaseDate([{ issued_at: null }, { issued_at: '2026-01-10' }])).toBe('2026-01-10')
    expect(latestReleaseDate([{ issued_at: null }])).toBeNull()
  })
})

describe('uniformSummary', () => {
  const rows: UniformReleaseRow[] = [
    { issued_at: '2026-01-10', returned_at: null, quantity: 2, unit_value: 150 },
    { issued_at: '2026-02-01', returned_at: '2026-05-01', quantity: 1, unit_value: 500 },
    { issued_at: '2026-03-05', returned_at: null, quantity: 3, unit_value: null },
  ]
  it('counts total issued quantity', () => {
    expect(uniformSummary(rows).issuedCount).toBe(6)
  })
  it('counts outstanding (not-yet-returned) quantity', () => {
    expect(uniformSummary(rows).outstandingCount).toBe(5)
  })
  it('sums quantity * unit_value, treating null unit_value as 0', () => {
    expect(uniformSummary(rows).totalValue).toBe(800)
  })
  it('returns zeros for an empty list', () => {
    expect(uniformSummary([])).toEqual({ issuedCount: 0, outstandingCount: 0, totalValue: 0 })
  })
})
