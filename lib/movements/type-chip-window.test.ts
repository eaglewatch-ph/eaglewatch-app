import { describe, it, expect } from 'vitest'
import {
  parseTypeChipWindow,
  typeChipWindowStart,
} from './type-chip-window'

describe('parseTypeChipWindow', () => {
  it('accepts the three known windows', () => {
    expect(parseTypeChipWindow('30d')).toBe('30d')
    expect(parseTypeChipWindow('month')).toBe('month')
    expect(parseTypeChipWindow('all')).toBe('all')
  })

  it('falls back to the 30-day default on missing or junk input', () => {
    expect(parseTypeChipWindow(undefined)).toBe('30d')
    expect(parseTypeChipWindow('')).toBe('30d')
    expect(parseTypeChipWindow('7d')).toBe('30d')
    expect(parseTypeChipWindow('ALL')).toBe('30d')
  })
})

describe('typeChipWindowStart', () => {
  it('30d spans 30 calendar days inclusive of today', () => {
    expect(typeChipWindowStart('30d', '2026-08-05')).toBe('2026-07-07')
  })

  it('30d crosses month and year boundaries correctly', () => {
    expect(typeChipWindowStart('30d', '2026-01-15')).toBe('2025-12-17')
  })

  it('month returns the first of the current PHT month', () => {
    expect(typeChipWindowStart('month', '2026-08-05')).toBe('2026-08-01')
    expect(typeChipWindowStart('month', '2026-08-01')).toBe('2026-08-01')
  })

  it('all is unbounded', () => {
    expect(typeChipWindowStart('all', '2026-08-05')).toBeNull()
  })
})
