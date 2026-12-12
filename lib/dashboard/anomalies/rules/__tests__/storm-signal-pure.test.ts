// lib/dashboard/anomalies/rules/__tests__/storm-signal-pure.test.ts
import { describe, it, expect } from 'vitest'
import { selectStormAffected, canonicalProvinceName } from '../storm-signal-pure'

const dets = [
  { id: 'a', name: 'Site A', lat: 1, lng: 1 }, // → Cavite
  { id: 'b', name: 'Site B', lat: 2, lng: 2 }, // → Batangas (no signal)
  { id: 'c', name: 'Site C', lat: 9, lng: 9 }, // → null province
]
const provinceFor = (lat: number) => (lat === 1 ? 'Cavite' : lat === 2 ? 'Batangas' : null)
const signals = new Map<string, number>([['cavite', 3]])

describe('selectStormAffected', () => {
  it('returns only detachments whose province has a signal, with level + province', () => {
    const out = selectStormAffected(dets, signals, (lat, lng) => provinceFor(lat))
    expect(out).toEqual([{ id: 'a', name: 'Site A', province: 'Cavite', level: 3 }])
  })
  it('returns [] when no signals are active', () => {
    expect(selectStormAffected(dets, new Map(), (lat) => provinceFor(lat))).toEqual([])
  })
})

describe('canonicalProvinceName', () => {
  it('collapses NCR district variants to Metro Manila', () => {
    expect(canonicalProvinceName('NCR, City of Manila, First District')).toBe('Metro Manila')
    expect(canonicalProvinceName('NCR, Second District')).toBe('Metro Manila')
    expect(canonicalProvinceName('NCR, Third District')).toBe('Metro Manila')
    expect(canonicalProvinceName('NCR, Fourth District')).toBe('Metro Manila')
  })
  it('collapses NCR + National Capital Region + Metro Manila to Metro Manila', () => {
    expect(canonicalProvinceName('NCR')).toBe('Metro Manila')
    expect(canonicalProvinceName('National Capital Region')).toBe('Metro Manila')
    expect(canonicalProvinceName('Metro Manila')).toBe('Metro Manila')
    expect(canonicalProvinceName('Metropolitan Manila')).toBe('Metro Manila')
  })
  it('passes non-NCR province names through (trimmed)', () => {
    expect(canonicalProvinceName('  Cavite ')).toBe('Cavite')
    expect(canonicalProvinceName('Cebu')).toBe('Cebu')
    expect(canonicalProvinceName('Batangas')).toBe('Batangas')
  })
})
