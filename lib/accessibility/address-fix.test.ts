// lib/accessibility/address-fix.test.ts
import { describe, expect, it } from 'vitest'
import { ADDRESS_FIX_META, classifyAddressFix, type AddressFixInput } from './address-fix'

function input(over: Partial<AddressFixInput> = {}): AddressFixInput {
  return {
    hasHomeCoords: false,
    homePrecision: null,
    city: 'Quezon City',
    dismissedAt: null,
    ...over,
  }
}

describe('classifyAddressFix', () => {
  it('returns null for routable homes (rooftop/range with coords)', () => {
    expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'rooftop' }))).toBeNull()
    expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'range' }))).toBeNull()
  })

  it('routability beats dismissal — a fixed row leaves the worklist entirely', () => {
    expect(classifyAddressFix(input({
      hasHomeCoords: true, homePrecision: 'rooftop', dismissedAt: '2026-08-18T00:00:00Z',
    }))).toBeNull()
  })

  it('dismissal beats every non-routable category', () => {
    expect(classifyAddressFix(input({ dismissedAt: '2026-08-18T00:00:00Z' }))).toBe('dismissed')
    expect(classifyAddressFix(input({
      hasHomeCoords: true, homePrecision: 'approximate', city: 'Cavite',
      dismissedAt: '2026-08-18T00:00:00Z',
    }))).toBe('dismissed')
  })

  it('never-attempted with a city → never_geocoded (free)', () => {
    // Never attempted = no coords AND precision null (the geocoder always
    // writes a precision, even 'failed').
    expect(classifyAddressFix(input({ hasHomeCoords: false, homePrecision: null }))).toBe('never_geocoded')
  })

  it('never-attempted WITHOUT a city → no_city (street-only geocodes are unreliable)', () => {
    expect(classifyAddressFix(input({ city: null }))).toBe('no_city')
    expect(classifyAddressFix(input({ city: '   ' }))).toBe('no_city')
  })

  it('geocoder-attempted rows with a blank city → no_city', () => {
    expect(classifyAddressFix(input({ homePrecision: 'failed', city: '' }))).toBe('no_city')
  })

  it('province in the city field → province_as_city', () => {
    for (const city of ['Cavite', 'bulacan', ' Pangasinan ', 'Rizal', 'Ilocos Norte', 'Nueva Ecija', 'Iloilo', 'Metro Manila']) {
      expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'approximate', city }))).toBe('province_as_city')
    }
  })

  it('strips a trailing "province" before matching', () => {
    expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'approximate', city: 'Rizal Province' }))).toBe('province_as_city')
  })

  it('real cities sharing a province name are NOT province matches', () => {
    for (const city of ['Quezon City', 'Cebu City', 'Batangas City', 'Tarlac City']) {
      expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'approximate', city }))).toBe('unresolvable')
    }
  })

  it('"Pampanga City" (province + spurious City) → unresolvable — documented deviation 3', () => {
    expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'approximate', city: 'Pampanga City' }))).toBe('unresolvable')
  })

  it('approximate/failed with a plausible city → unresolvable', () => {
    expect(classifyAddressFix(input({ hasHomeCoords: true, homePrecision: 'approximate', city: 'Baguio City' }))).toBe('unresolvable')
    expect(classifyAddressFix(input({ hasHomeCoords: false, homePrecision: 'failed', city: 'Calinog' }))).toBe('unresolvable')
  })

  it('every category has UI meta', () => {
    for (const c of ['never_geocoded', 'no_city', 'province_as_city', 'unresolvable', 'dismissed'] as const) {
      expect(ADDRESS_FIX_META[c].label.length).toBeGreaterThan(0)
      expect(ADDRESS_FIX_META[c].fix.length).toBeGreaterThan(0)
    }
  })
})
