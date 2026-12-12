// lib/showcase/__tests__/sectors.test.ts
import { describe, it, expect } from 'vitest'
import { SECTORS, sanitizeSectors } from '../sectors'

describe('sectors', () => {
  it('exposes the 8 canonical sectors in order', () => {
    expect(SECTORS).toHaveLength(8)
    expect(SECTORS).toEqual([
      'Commercial', 'Residential', 'Retail', 'Industrial',
      'Healthcare', 'Education', 'Hospitality', 'Logistics',
    ])
  })
  it('keeps only valid sectors, dedupes, preserves canonical order', () => {
    expect(sanitizeSectors(['Retail', 'bogus', 'Retail', 'Commercial'])).toEqual(['Commercial', 'Retail'])
  })
  it('returns [] for empty / non-array input', () => {
    expect(sanitizeSectors([])).toEqual([])
    expect(sanitizeSectors(undefined as unknown as string[])).toEqual([])
    expect(sanitizeSectors(null as unknown as string[])).toEqual([])
  })
})
