import { describe, it, expect } from 'vitest'
import { weightedFit, fitScore } from './score'
import { DEFAULT_FIT_WEIGHTS } from './weights'
import type { FitSubscore, FitGuardCore } from './types'

const sub = (key: any, value: number | null, weight: number): FitSubscore =>
  ({ key, value, weight, label: key, detail: '' })

describe('weightedFit', () => {
  it('renormalizes over present (non-null) factors', () => {
    // only distance (100 @ .5) and tenure (0 @ .1) present → 100*.5/(.5+.1)=83.33→83
    const subs = [sub('distance', 100, 0.5), sub('tenure', 0, 0.1), sub('training', null, 0.1)]
    expect(weightedFit(subs)).toBe(83)
  })
  it('returns 0 when every factor is null', () => {
    expect(weightedFit([sub('training', null, 0.1)])).toBe(0)
  })
})

describe('fitScore', () => {
  const guard: FitGuardCore = {
    id: 'g1', birth_date: '1990-01-01', height_feet: 5, height_inches: 8,
    educational_attainment: 'College Graduate', status: 'reserve', startDate: '2021-06-15',
    signals: { iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0, experienceMonths: null, training: { enrolled: false, requiredComplete: null, overallPct: null } },
  }
  it('builds overall + 7 subscores; eligible=true when screening passes/absent; hasNeed from site', () => {
    const r = fitScore(guard,
      { distanceKm: 4, commuteMinutes: null, commuteCalibrated: false, screening: null, need: { need: 3, regularGap: 3, relieverGap: 0, source: 'live' } },
      DEFAULT_FIT_WEIGHTS, '2026-06-15')
    expect(r.subscores).toHaveLength(7)
    expect(r.overall).toBeGreaterThan(0)
    expect(r.eligible).toBe(true)
    expect(r.hasNeed).toBe(true)
  })
  it('eligible=false when screening fails', () => {
    const r = fitScore(guard,
      { distanceKm: 4, screening: { pass: false, results: [], failures: [{ key: 'age' } as any] }, need: { need: 0, regularGap: 0, relieverGap: 0, source: 'none' } },
      DEFAULT_FIT_WEIGHTS, '2026-06-15')
    expect(r.eligible).toBe(false)
    expect(r.hasNeed).toBe(false)
  })
})
