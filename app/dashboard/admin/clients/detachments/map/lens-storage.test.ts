import { describe, it, expect, beforeEach, vi } from 'vitest'
import { parseLens, writeStoredLens, readStoredLens, LENS_STORAGE_KEY } from './lens-storage'

describe('parseLens', () => {
  it('accepts known lens keys', () => {
    expect(parseLens('coverage')).toBe('coverage')
    expect(parseLens('workforce')).toBe('workforce')
  })
  it('returns null for unknown / missing values', () => {
    expect(parseLens('bogus')).toBeNull()
    expect(parseLens('')).toBeNull()
    expect(parseLens(null)).toBeNull()
  })
  it('accepts trouble', () => {
    expect(parseLens('trouble')).toBe('trouble')
  })
})

describe('trouble lens round-trip', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    })
  })
  it('writeStoredLens("trouble") → readStoredLens() returns "trouble"', () => {
    writeStoredLens('trouble')
    expect(readStoredLens()).toBe('trouble')
  })
})
