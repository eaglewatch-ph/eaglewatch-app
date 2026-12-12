// lib/pagasa/__tests__/provinces.test.ts
import { describe, it, expect } from 'vitest'
import { resolveProvince, normalizeProvince } from '../provinces'

const SQUARE = {
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    properties: { name: 'Testland' },
    geometry: { type: 'Polygon', coordinates: [[[0, 0], [0, 2], [2, 2], [2, 0], [0, 0]]] },
  }],
} as const

describe('resolveProvince', () => {
  it('matches a point inside the polygon (note lat,lng order)', () => {
    expect(resolveProvince(1, 1, SQUARE as any)).toBe('Testland')
  })
  it('returns null for a point outside', () => {
    expect(resolveProvince(5, 5, SQUARE as any)).toBeNull()
  })
})

describe('normalizeProvince', () => {
  it('lowercases, trims, strips "province of"/diacritics noise', () => {
    expect(normalizeProvince('  Province of Cavite ')).toBe('cavite')
    expect(normalizeProvince('Davao del Sur')).toBe('davao del sur')
  })
})
