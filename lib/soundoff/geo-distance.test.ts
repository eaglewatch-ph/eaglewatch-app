import { describe, it, expect } from 'vitest'
import {
  distanceToPickedStore,
  nearestStore,
  formatDistanceKm,
  SOUNDOFF_FAR_KM,
} from './geo-distance'

// Real production coordinates from the 2026-08-27 A&F Mall of Asia
// investigation — the case this whole feature exists to prevent.
const AF_MOA = { id: 'af', name: 'Abercrombie & Fitch - Mall of Asia', latitude: 14.5354186, longitude: 120.9812113 }
const HULONG_DUHAT = { id: 'hd', name: 'McDo Store 070', latitude: 14.676311, longitude: 120.9427006 }
const BSU_MALOLOS = { id: 'bsu', name: 'McDo Store 045', latitude: 14.8600388, longitude: 120.8095398 }

describe('distanceToPickedStore', () => {
  it('flags Gorvena: standing at Store 070, filed against A&F (16 km)', () => {
    const r = distanceToPickedStore({ lat: 14.67609, lng: 120.94296 }, AF_MOA)
    expect(r).not.toBeNull()
    expect(r!.km).toBeGreaterThan(15)
    expect(r!.km).toBeLessThan(17)
    expect(r!.isFar).toBe(true)
  })

  it('flags Belvakosa: standing at Store 045, filed against A&F (40 km)', () => {
    const r = distanceToPickedStore({ lat: 14.85532, lng: 120.81515 }, AF_MOA)
    expect(r!.km).toBeGreaterThan(38)
    expect(r!.isFar).toBe(true)
  })

  it('does NOT flag Mendikoverta, who is genuinely at A&F', () => {
    const r = distanceToPickedStore({ lat: 14.53470, lng: 120.98253 }, AF_MOA)
    expect(r!.km).toBeLessThan(1)
    expect(r!.isFar).toBe(false)
  })

  it('does not fire on ordinary GPS drift just under the threshold', () => {
    // ~0.09 deg latitude ≈ 9.9 km — inside the threshold, so no warning.
    const r = distanceToPickedStore({ lat: AF_MOA.latitude + 0.089, lng: AF_MOA.longitude }, AF_MOA)
    expect(r!.km).toBeLessThan(SOUNDOFF_FAR_KM)
    expect(r!.isFar).toBe(false)
  })

  it('returns null — "cannot tell", not "fine" — when the store has no coordinates', () => {
    expect(distanceToPickedStore({ lat: 14.6, lng: 120.9 }, { id: 'x', name: 'X' })).toBeNull()
    expect(
      distanceToPickedStore({ lat: 14.6, lng: 120.9 }, { id: 'x', name: 'X', latitude: null, longitude: null }),
    ).toBeNull()
  })

  it('returns null when the guard has no fix (the offline / GPS-denied path)', () => {
    expect(distanceToPickedStore(null, AF_MOA)).toBeNull()
    expect(distanceToPickedStore(undefined, AF_MOA)).toBeNull()
    expect(distanceToPickedStore({ lat: NaN, lng: 120.9 }, AF_MOA)).toBeNull()
  })

  it('treats 0,0 (Null Island) as no fix rather than a position off Africa', () => {
    // Without this guard every store would read as ~1,600 km away and the
    // warning would fire on every sound-off from a phone that returned nothing.
    expect(distanceToPickedStore({ lat: 0, lng: 0 }, AF_MOA)).toBeNull()
    expect(distanceToPickedStore({ lat: 14.6, lng: 120.9 }, { id: 'z', name: 'Z', latitude: 0, longitude: 0 })).toBeNull()
  })

  it('honours a caller-supplied threshold', () => {
    const coords = { lat: 14.67609, lng: 120.94296 }
    expect(distanceToPickedStore(coords, AF_MOA, 20)!.isFar).toBe(false)
    expect(distanceToPickedStore(coords, AF_MOA, 5)!.isFar).toBe(true)
  })
})

describe('nearestStore', () => {
  const pool = [AF_MOA, HULONG_DUHAT, BSU_MALOLOS]

  it('names the store the guard is actually standing at', () => {
    const r = nearestStore({ lat: 14.67609, lng: 120.94296 }, pool)
    expect(r!.store.id).toBe('hd')
    expect(r!.km).toBeLessThan(1)
  })

  it('never suggests the store already picked', () => {
    const r = nearestStore({ lat: 14.53470, lng: 120.98253 }, pool, 'af')
    expect(r!.store.id).not.toBe('af')
  })

  it('skips stores with no coordinates instead of ranking them as 0 km', () => {
    const r = nearestStore({ lat: 14.85532, lng: 120.81515 }, [
      { id: 'blank', name: 'No coords' },
      BSU_MALOLOS,
    ])
    expect(r!.store.id).toBe('bsu')
  })

  it('returns null with no fix or an empty pool', () => {
    expect(nearestStore(null, pool)).toBeNull()
    expect(nearestStore({ lat: 14.6, lng: 120.9 }, [])).toBeNull()
  })
})

describe('formatDistanceKm', () => {
  it('renders sub-kilometre as metres — a phone fix is not precise to 100 m', () => {
    expect(formatDistanceKm(0.39)).toBe('400 m')
  })
  it('keeps one decimal in the single-digit km range', () => {
    expect(formatDistanceKm(16.2)).toBe('16 km')
    expect(formatDistanceKm(2.34)).toBe('2.3 km')
  })
  it('rounds to whole km once double digits', () => {
    expect(formatDistanceKm(40.23)).toBe('40 km')
  })
  it('degrades instead of printing NaN', () => {
    expect(formatDistanceKm(NaN)).toBe('—')
  })
})
