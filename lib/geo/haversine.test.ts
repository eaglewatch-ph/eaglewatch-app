import { describe, it, expect } from 'vitest'
import { haversineKm } from './haversine'

describe('haversineKm', () => {
  it('is zero for identical points', () => {
    expect(haversineKm(14.5995, 120.9842, 14.5995, 120.9842)).toBe(0)
  })
  it('computes Manila → Cebu ~ 570km (±10km)', () => {
    const d = haversineKm(14.5995, 120.9842, 10.3157, 123.8854)
    expect(d).toBeGreaterThan(560)
    expect(d).toBeLessThan(580)
  })
  it('computes a ~1km short hop within Metro Manila (±0.1km)', () => {
    const d = haversineKm(14.5995, 120.9842, 14.6085, 120.9842)
    expect(d).toBeGreaterThan(0.95)
    expect(d).toBeLessThan(1.05)
  })
  it('is symmetric', () => {
    const a = haversineKm(14.5, 121.0, 10.3, 123.9)
    const b = haversineKm(10.3, 123.9, 14.5, 121.0)
    expect(Math.abs(a - b)).toBeLessThan(1e-9)
  })
})
