import { describe, it, expect } from 'vitest'
import { parseDisplayMode, parseHeatMetric } from './heat-storage'

describe('heat-storage parsers', () => {
  it('parseDisplayMode falls back to pins for unknown/null', () => {
    expect(parseDisplayMode('heat')).toBe('heat')
    expect(parseDisplayMode('pins')).toBe('pins')
    expect(parseDisplayMode(null)).toBe('pins')
    expect(parseDisplayMode('garbage')).toBe('pins')
  })
  it('parseHeatMetric falls back to density for unknown/null', () => {
    expect(parseHeatMetric('movements')).toBe('movements')
    expect(parseHeatMetric(null)).toBe('density')
    expect(parseHeatMetric('garbage')).toBe('density')
  })
})
