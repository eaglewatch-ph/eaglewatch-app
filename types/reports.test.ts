// types/reports.test.ts
import { describe, it, expect } from 'vitest'
import { INCIDENT_RATING_SCALES, INCIDENT_RATING_ANCHORS } from './reports'

describe('incident rating scales', () => {
  it('names the three scales the way the spec and the client email expect', () => {
    expect(INCIDENT_RATING_SCALES.criticality.label).toBe('Criticality')
    expect(INCIDENT_RATING_SCALES.agency.label).toBe('Agency response')
    expect(INCIDENT_RATING_SCALES.agency.scale).toBe('1 = No response from Eagle Watch, 10 = Fully engaged and in control')
    expect(INCIDENT_RATING_SCALES.guard.label).toBe('Guard controllability')
  })
  it('has exactly ten non-empty anchors per scale, indexed 1..10', () => {
    for (const key of ['criticality', 'agency', 'guard'] as const) {
      const a = INCIDENT_RATING_ANCHORS[key]
      expect(a).toHaveLength(10)
      a.forEach((s) => expect(s.trim().length).toBeGreaterThan(3))
    }
    expect(INCIDENT_RATING_ANCHORS.agency[0]).toMatch(/no response/i)
    expect(INCIDENT_RATING_ANCHORS.guard[9]).toMatch(/entirely within the guard/i)
  })
})
