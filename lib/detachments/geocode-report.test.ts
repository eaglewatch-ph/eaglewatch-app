import { describe, it, expect } from 'vitest'
import { summarizeGeocodeResults, locationFieldsChanged } from './geocode-report'

describe('summarizeGeocodeResults', () => {
  it('counts results by precision and lists the ones needing attention', () => {
    const r = summarizeGeocodeResults([
      { id: '1', name: 'A', precision: 'rooftop' },
      { id: '2', name: 'B', precision: 'rooftop' },
      { id: '3', name: 'C', precision: 'approximate' },
      { id: '4', name: 'D', precision: 'failed' },
    ])
    expect(r.total).toBe(4)
    expect(r.counts).toEqual({ rooftop: 2, range: 0, approximate: 1, manual: 0, failed: 1 })
    expect(r.precisePct).toBe(50) // rooftop+range over total
    expect(r.needsAttention.map((x) => x.id)).toEqual(['3', '4']) // approximate + failed
  })

  it('handles an empty batch without dividing by zero', () => {
    const r = summarizeGeocodeResults([])
    expect(r.total).toBe(0)
    expect(r.precisePct).toBe(0)
    expect(r.needsAttention).toEqual([])
    expect(r.bySource).toEqual({ places: 0, google: 0, manual: 0 })
  })

  it('breaks precise hits down by provenance, ignoring imprecise rows', () => {
    const r = summarizeGeocodeResults([
      { id: '1', name: 'A', precision: 'rooftop', source: 'places' },
      { id: '2', name: 'B', precision: 'rooftop', source: 'places' },
      { id: '3', name: 'C', precision: 'range', source: 'google' },
      { id: '4', name: 'D', precision: 'approximate', source: 'google' }, // not precise → not counted
      { id: '5', name: 'E', precision: 'rooftop' }, // missing source → ignored in bySource
    ])
    expect(r.bySource).toEqual({ places: 2, google: 1, manual: 0 })
  })
})

describe('locationFieldsChanged', () => {
  const base = { name: 'X', address_1: 'A', address_2: 'B', city: 'Makati', area: 'NCR' }
  it('returns true when any location field changes', () => {
    expect(locationFieldsChanged(base, { ...base, address_1: 'A2' })).toBe(true)
    expect(locationFieldsChanged(base, { ...base, city: 'Taguig' })).toBe(true)
    expect(locationFieldsChanged(base, { ...base, name: 'Y' })).toBe(true)
  })
  it('returns false when location fields are identical (ignoring unrelated fields)', () => {
    expect(locationFieldsChanged(base, { ...base })).toBe(false)
  })
  it('city differing only by case/spacing is not a location change', () => {
    expect(locationFieldsChanged({ ...base, city: 'QUEZON CITY' }, { ...base, city: 'Quezon City' })).toBe(false)
    expect(locationFieldsChanged({ ...base, city: 'Quezon  City ' }, { ...base, city: 'quezon city' })).toBe(false)
  })
  it('a real city change is still a location change', () => {
    expect(locationFieldsChanged({ ...base, city: 'QUEZON CITY' }, { ...base, city: 'Makati' })).toBe(true)
  })
  it('other fields stay case-sensitive', () => {
    expect(locationFieldsChanged({ ...base, address_1: 'A' }, { ...base, address_1: 'a' })).toBe(true)
  })
  it('treats null and empty string as equal', () => {
    expect(locationFieldsChanged({ ...base, address_2: null }, { ...base, address_2: '' })).toBe(false)
  })
})
