// lib/uir/density.test.ts
import { describe, it, expect } from 'vitest'
import { parseDensityPref, serializeDensityPref } from './density'

describe('parseDensityPref', () => {
  it('parses the two valid stored values', () => {
    expect(parseDensityPref('compact')).toBe(true)
    expect(parseDensityPref('comfortable')).toBe(false)
  })

  it('returns null for null / empty / unknown so the global default wins', () => {
    expect(parseDensityPref(null)).toBeNull()
    expect(parseDensityPref('')).toBeNull()
    expect(parseDensityPref('dense')).toBeNull()
    expect(parseDensityPref('true')).toBeNull()
    expect(parseDensityPref('COMPACT')).toBeNull()
  })
})

describe('serializeDensityPref', () => {
  it('maps the boolean back to the stored string', () => {
    expect(serializeDensityPref(true)).toBe('compact')
    expect(serializeDensityPref(false)).toBe('comfortable')
  })

  it('round-trips through parse', () => {
    for (const dense of [true, false]) {
      expect(parseDensityPref(serializeDensityPref(dense))).toBe(dense)
    }
  })
})
