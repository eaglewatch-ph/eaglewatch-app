import { describe, it, expect } from 'vitest'
import { rankFitSites } from './rank'
import { DEFAULT_FIT_WEIGHTS } from './weights'
import { commuteSubscore, commuteMinutesForKm } from './subscores'
import type { FitGuardCore } from './types'
import type { RankedPlacementSite } from '@/lib/placement/types'

const guard: FitGuardCore = {
  id: 'g1', birth_date: '1990-01-01', height_feet: 5, height_inches: 8,
  educational_attainment: 'College Graduate', status: 'reserve', startDate: '2021-06-15',
  signals: { iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0, experienceMonths: null, training: { enrolled: false, requiredComplete: null, overallPct: null } },
}
const site = (id: string, distanceKm: number, need: number, pass = true): RankedPlacementSite => ({
  detachmentId: id, name: id, clientId: null, clientName: null, city: null, area: null, address: null, mdBdoPattern: null,
  contactName: null, contactNumber: null, commanderName: null, commanderContact: null,
  clusterKey: null, clusterMemberNames: [],
  lat: 14, lng: 121, need: { need, regularGap: need, relieverGap: 0, source: 'live' },
  criteria: { min_age: null, max_age: null, min_height_cm: null, min_education: null, extra: {}, sources: {} as any },
  minYearsExperience: null,
  distanceKm, screening: pass ? null : { pass: false, results: [], failures: [{ key: 'age' } as any] },
})

describe('rankFitSites', () => {
  it('attaches a FitResult to each site and sorts by overall desc', () => {
    const out = rankFitSites(guard, [site('far', 30, 5), site('near', 2, 5)], DEFAULT_FIT_WEIGHTS, '2026-06-15')
    expect(out[0].detachmentId).toBe('near') // proximity-first → closer wins
    expect(out[0].fit.overall).toBeGreaterThan(out[1].fit.overall)
  })
  it('onlyNeed filters need=0; onlyEligible filters screening fails', () => {
    const sites = [site('a', 2, 0), site('b', 2, 5), site('c', 2, 5, false)]
    expect(rankFitSites(guard, sites, DEFAULT_FIT_WEIGHTS, '2026-06-15', { onlyNeed: true }).map(s => s.detachmentId)).toEqual(['b', 'c'])
    expect(rankFitSites(guard, sites, DEFAULT_FIT_WEIGHTS, '2026-06-15', { onlyEligible: true }).map(s => s.detachmentId).sort()).toEqual(['a', 'b'])
  })
  it("excludeDetachmentId drops the guard's current site", () => {
    const out = rankFitSites(guard, [site('home', 0, 5), site('other', 2, 5)], DEFAULT_FIT_WEIGHTS, '2026-06-15', { excludeDetachmentId: 'home' })
    expect(out.map(s => s.detachmentId)).toEqual(['other'])
  })
  it('distanceCountsInScore:false drops distance from the score but keeps distanceKm for display/tiebreak', () => {
    const sites = [site('far', 30, 5), site('near', 2, 5)]
    const scored = rankFitSites(guard, sites, DEFAULT_FIT_WEIGHTS, '2026-06-15', { distanceCountsInScore: false })
    // distance sub-score is no-data (null) → not counted
    const distSub = scored[0].fit.subscores.find((s) => s.key === 'distance')!
    expect(distSub.value).toBeNull()
    // with a clean record both sites score identically (distance excluded) …
    expect(scored[0].fit.overall).toBe(scored[1].fit.overall)
    // … so the closer site still wins on the distanceKm tiebreak, and distanceKm is preserved
    expect(scored[0].detachmentId).toBe('near')
    expect(scored[0].distanceKm).toBe(2)
    // sanity: with distance counted (default), the score DOES differ
    const counted = rankFitSites(guard, sites, DEFAULT_FIT_WEIGHTS, '2026-06-15')
    expect(counted[0].fit.overall).not.toBe(counted[1].fit.overall)
  })

  describe('commute wiring', () => {
    it('uses the claim-calibrated personal speed when supplied', () => {
      const out = rankFitSites(guard, [site('s', 15, 5)], DEFAULT_FIT_WEIGHTS, '2026-06-15', { personalSpeedKmh: 30 })
      const commute = out[0].fit.subscores.find((s) => s.key === 'commute')!
      // 15 km / 30 km/h * 60 = 30 min → commuteSubscore(30) = 88
      expect(commute.value).toBe(commuteSubscore(commuteMinutesForKm(15, 30)))
      expect(commute.value).toBe(88)
      expect(commute.detail).toContain('claim-calibrated')
    })

    it('falls back to the shared 15 km/h default without a personal speed', () => {
      const out = rankFitSites(guard, [site('s', 15, 5)], DEFAULT_FIT_WEIGHTS, '2026-06-15')
      const commute = out[0].fit.subscores.find((s) => s.key === 'commute')!
      // 15 km / 15 km/h default * 60 = 60 min → commuteSubscore(60) = 75
      expect(commute.value).toBe(commuteSubscore(commuteMinutesForKm(15, null)))
      expect(commute.value).toBe(75)
      expect(commute.detail).not.toContain('claim-calibrated')
    })

    it('is null when distance does not count in the score', () => {
      const out = rankFitSites(guard, [site('s', 15, 5)], DEFAULT_FIT_WEIGHTS, '2026-06-15', { distanceCountsInScore: false })
      const commute = out[0].fit.subscores.find((s) => s.key === 'commute')!
      expect(commute.value).toBeNull()
    })
  })
})
