import { describe, it, expect } from 'vitest'
import { rankSites } from './rank'
import type { PlacementSite } from './types'
import type { ResolvedScreeningCriteria } from '@/lib/screening/types'

const noCriteria: ResolvedScreeningCriteria = {
  min_age: null, max_age: null, min_height_cm: null, min_education: null,
  extra: {}, sources: { min_age: null, max_age: null, min_height_cm: null, min_education: null },
}
const heightCriteria: ResolvedScreeningCriteria = { ...noCriteria, min_height_cm: 170, sources: { ...noCriteria.sources, min_height_cm: 'detachment' } }

function site(id: string, lat: number, lng: number, need: number, criteria = noCriteria): PlacementSite {
  return {
    detachmentId: id, name: id, clientId: null, clientName: null, city: null, area: null, address: null, mdBdoPattern: null,
    contactName: null, contactNumber: null, commanderName: null, commanderContact: null,
    clusterKey: null, clusterMemberNames: [],
    lat, lng, criteria, need: { need, regularGap: need, relieverGap: 0, source: 'live' },
    minYearsExperience: null,
  }
}
const applicant = { lat: 14.5995, lng: 120.9842 }

describe('rankSites', () => {
  it('sorts by ascending distance', () => {
    const out = rankSites(applicant, [site('far', 10.3, 123.9, 5), site('near', 14.61, 120.99, 1)], { credentials: null, asOf: '2026-06-14' })
    expect(out.map((s) => s.detachmentId)).toEqual(['near', 'far'])
    expect(out[0].distanceKm).toBeLessThan(out[1].distanceKm)
  })
  it('leaves screening null in Stage 1 (no credentials)', () => {
    const out = rankSites(applicant, [site('a', 14.6, 121.0, 1)], { credentials: null, asOf: '2026-06-14' })
    expect(out[0].screening).toBeNull()
  })
  it('Stage 2: attaches a passing/failing ScreeningResult per site', () => {
    const tall = { birth_date: '1995-01-01', height_feet: 5, height_inches: 8, educational_attainment: 'College Graduate' }
    const out = rankSites(applicant, [site('h', 14.6, 121.0, 1, heightCriteria)], { credentials: tall, asOf: '2026-06-14' })
    expect(out[0].screening?.pass).toBe(true)
    const short = { ...tall, height_inches: 5 }
    const out2 = rankSites(applicant, [site('h', 14.6, 121.0, 1, heightCriteria)], { credentials: short, asOf: '2026-06-14' })
    expect(out2[0].screening?.pass).toBe(false)
    expect(out2[0].screening?.failures.some((f) => f.key === 'height')).toBe(true)
  })
  it('filters out sites beyond maxDistanceKm', () => {
    const out = rankSites(applicant, [site('far', 10.3, 123.9, 5), site('near', 14.61, 120.99, 1)], { credentials: null, asOf: '2026-06-14', maxDistanceKm: 50 })
    expect(out.map((s) => s.detachmentId)).toEqual(['near'])
  })
  it('caps to maxResults after sorting', () => {
    const sites = [site('a', 14.61, 120.99, 1), site('b', 14.62, 120.99, 1), site('c', 14.63, 120.99, 1)]
    const out = rankSites(applicant, sites, { credentials: null, asOf: '2026-06-14', maxResults: 2 })
    expect(out).toHaveLength(2)
  })
})
