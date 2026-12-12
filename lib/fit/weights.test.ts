import { describe, it, expect } from 'vitest'
import { DEFAULT_FIT_WEIGHTS, parseFitWeights, serializeFitWeights, clampWeight, FACTOR_LABELS, FACTORS } from './weights'

describe('fit weights', () => {
  it('default is proximity-first and sums to 1', () => {
    expect(DEFAULT_FIT_WEIGHTS).toEqual({ distance: 0.35, commute: 0.10, discipline: 0.12, attendance: 0.12, tenure: 0.10, experience: 0.11, training: 0.10 })
    const sum = Object.values(DEFAULT_FIT_WEIGHTS).reduce((a, b) => a + b, 0)
    expect(sum).toBeCloseTo(1, 6)
  })
  it('parseFitWeights returns defaults on null / invalid JSON', () => {
    expect(parseFitWeights(null)).toEqual(DEFAULT_FIT_WEIGHTS)
    expect(parseFitWeights('not json')).toEqual(DEFAULT_FIT_WEIGHTS)
    expect(parseFitWeights('{}')).toEqual(DEFAULT_FIT_WEIGHTS)
  })
  it('parseFitWeights clamps each factor to [0,1] and fills missing from default', () => {
    const w = parseFitWeights(JSON.stringify({ distance: 2, discipline: -1 }))
    expect(w.distance).toBe(1)
    expect(w.discipline).toBe(0)
    expect(w.tenure).toBe(DEFAULT_FIT_WEIGHTS.tenure) // missing → default
  })
  it('serialize→parse round-trips', () => {
    const w = { distance: 0.4, commute: 0.1, discipline: 0.2, attendance: 0.2, tenure: 0.1, experience: 0.0, training: 0.1 }
    expect(parseFitWeights(serializeFitWeights(w))).toEqual(w)
  })
  it('clampWeight rounds to 2 decimals within [0,1]', () => {
    expect(clampWeight(0.333333)).toBe(0.33)
    expect(clampWeight(-5)).toBe(0)
    expect(clampWeight(99)).toBe(1)
  })
  it('FACTOR_LABELS covers all 7 factors', () => {
    expect(Object.keys(FACTOR_LABELS).sort()).toEqual(['attendance', 'commute', 'discipline', 'distance', 'experience', 'tenure', 'training'])
  })
  it('DEFAULT_FIT_WEIGHTS includes experience and sums to ~1', () => {
    expect(DEFAULT_FIT_WEIGHTS.experience).toBeGreaterThan(0)
    const sum = Object.values(DEFAULT_FIT_WEIGHTS).reduce((a, b) => a + b, 0)
    expect(sum).toBeCloseTo(1, 5)
  })
  it('FACTORS is exported and contains experience', () => {
    expect(FACTORS).toContain('experience')
    expect(FACTORS).toContain('commute')
    expect(FACTORS).toHaveLength(7)
  })
  it('parse/serialize round-trips experience', () => {
    const w = parseFitWeights(serializeFitWeights({ ...DEFAULT_FIT_WEIGHTS, experience: 0.2 }))
    expect(w.experience).toBe(0.2)
  })
})
