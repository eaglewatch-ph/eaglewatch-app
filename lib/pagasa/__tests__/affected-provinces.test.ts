import { describe, it, expect } from 'vitest'
import { affectedProvinceFeatures } from '../affected-provinces'
import type { SignalLevel } from '../colors'

const fc = {
  type: 'FeatureCollection' as const,
  features: [
    { type: 'Feature' as const, properties: { name: 'Albay' }, geometry: { type: 'Polygon', coordinates: [] } },
    { type: 'Feature' as const, properties: { name: 'Cebu' }, geometry: { type: 'Polygon', coordinates: [] } },
    // The GeoJSON splits NCR into multiple district features; all must light up
    // when a single "Metro Manila" signal is issued (canonicalProvinceName collapse).
    { type: 'Feature' as const, properties: { name: 'NCR, City of Manila, First District' }, geometry: { type: 'Polygon', coordinates: [] } },
    { type: 'Feature' as const, properties: { name: 'NCR, Second District' }, geometry: { type: 'Polygon', coordinates: [] } },
    { type: 'Feature' as const, properties: { name: 'NCR, Fourth District' }, geometry: { type: 'Polygon', coordinates: [] } },
  ],
}

describe('affectedProvinceFeatures', () => {
  it('keeps only signalled provinces and tags each with its level', () => {
    const signals = new Map<string, SignalLevel>([['albay', 3]])
    const out = affectedProvinceFeatures(signals, fc)
    expect(out.features).toHaveLength(1)
    expect(out.features[0].properties).toEqual({ name: 'Albay', level: 3 })
  })

  it('lights every NCR district when Metro Manila is signalled', () => {
    const signals = new Map<string, SignalLevel>([['metro manila', 2]])
    const out = affectedProvinceFeatures(signals, fc)
    expect(out.features).toHaveLength(3) // all three NCR district features, none of the others
    expect(out.features.every((f) => f.properties.level === 2)).toBe(true)
    expect(out.features.map((f) => f.properties.name)).toEqual([
      'NCR, City of Manila, First District',
      'NCR, Second District',
      'NCR, Fourth District',
    ])
  })

  it('returns an empty collection for no signals', () => {
    expect(affectedProvinceFeatures(new Map(), fc).features).toHaveLength(0)
  })
})
