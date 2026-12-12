import { it, expect } from 'vitest'
import { scoreCandidate, rankCandidates, partitionByGroup } from './candidates'
import { DEFAULT_FIT_WEIGHTS } from '@/lib/fit/weights'
import type { CandidateInput, RankTargetContext } from './types'

const ctx: RankTargetContext = {
  criteria: { min_age: null, max_age: null, min_height_cm: null, min_education: null, extra: {}, sources: {} } as any,
  need: { need: 10, regularGap: 8, relieverGap: 2, source: 'live' } as any,
}
const base = (id: string, dist: number | null): CandidateInput => ({
  guardId: id, fullName: id, guardCode: null, status: 'reserve', group: 'available',
  guard: { id, birth_date: '1990-01-01', height_feet: 5, height_inches: 8, educational_attainment: 'College Graduate',
           status: 'reserve', startDate: '2020-01-01',
           signals: { iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0, experienceMonths: null,
                      training: { enrolled: false, requiredComplete: null, overallPct: null } } },
  distanceKm: dist, homeLat: null, homeLng: null, distanceCountsInScore: dist != null, availabilityDate: null,
  sourceDetachmentId: null, sourceDetachmentName: null, sourceBalance: null, overqualifiedAtSource: false,
})

it('scoreCandidate returns a RosterCandidate with fit + screening', () => {
  const c = scoreCandidate(base('a', 1), ctx, DEFAULT_FIT_WEIGHTS, '2026-06-16')
  expect(c.fit.overall).toBeGreaterThan(0)
  expect(c.guardId).toBe('a')
  expect('guard' in c).toBe(false) // FitGuardCore stripped
})
it('rankCandidates sorts by fit desc, nearer wins ties', () => {
  const ranked = rankCandidates([base('far', 30), base('near', 1)], ctx, DEFAULT_FIT_WEIGHTS, '2026-06-16')
  expect(ranked[0].guardId).toBe('near')
})
it('rankCandidates distance tiebreaker: equal fit → nearer first', () => {
  // distanceCountsInScore:false zeros distance out of the fit score, so both
  // guards have identical fit.overall and only the distanceKm tiebreaker decides.
  const a = { ...base('far', 30), distanceCountsInScore: false }
  const b = { ...base('near', 2), distanceCountsInScore: false }
  const ranked = rankCandidates([a, b], ctx, DEFAULT_FIT_WEIGHTS, '2026-06-16')
  expect(ranked[0].fit.overall).toBe(ranked[1].fit.overall) // tie confirmed
  expect(ranked.map((c) => c.guardId)).toEqual(['near', 'far'])
})
it('commute subscore is wired: non-null when distance counts, null when it does not', () => {
  const withDist = scoreCandidate(base('a', 5), ctx, DEFAULT_FIT_WEIGHTS, '2026-06-16')
  const commuteWith = withDist.fit.subscores.find((s) => s.key === 'commute')!
  expect(commuteWith.value).not.toBeNull()

  const noDist = scoreCandidate({ ...base('b', 5), distanceCountsInScore: false }, ctx, DEFAULT_FIT_WEIGHTS, '2026-06-16')
  const commuteWithout = noDist.fit.subscores.find((s) => s.key === 'commute')!
  expect(commuteWithout.value).toBeNull()
})
it('partitionByGroup splits available vs transfer', () => {
  const t = { ...base('t', 2), group: 'transfer' as const }
  const { available, transfer } = partitionByGroup(
    rankCandidates([base('a', 1), t], ctx, DEFAULT_FIT_WEIGHTS, '2026-06-16'))
  expect(available.map((c) => c.guardId)).toEqual(['a'])
  expect(transfer.map((c) => c.guardId)).toEqual(['t'])
})
