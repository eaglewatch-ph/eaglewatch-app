import { describe, it, expect } from 'vitest'
import {
  distanceSubscore, tenureSubscore, disciplineSubscore, attendanceSubscore,
  trainingSubscore, monthsBetween, MAX_USEFUL_KM, TENURE_FULL_MONTHS, buildSubscores,
  experienceSubscore, EXPERIENCE_FULL_MONTHS,
  commuteSubscore, personalSpeedKmh, commuteMinutesForKm, MAX_USEFUL_COMMUTE_MINUTES,
} from './subscores'
import { DEFAULT_FIT_WEIGHTS } from './weights'
import type { GuardSignals } from './types'

describe('distanceSubscore', () => {
  it('null when distance unknown', () => expect(distanceSubscore(null)).toBeNull())
  it('100 at 0 km, 0 at/over the cap, linear between', () => {
    expect(distanceSubscore(0)).toBe(100)
    expect(distanceSubscore(MAX_USEFUL_KM)).toBe(0)
    expect(distanceSubscore(MAX_USEFUL_KM * 2)).toBe(0)
    expect(distanceSubscore(MAX_USEFUL_KM / 2)).toBe(50)
  })
})

describe('tenureSubscore', () => {
  it('null when no months', () => expect(tenureSubscore(null)).toBeNull())
  it('0 at 0 months, 100 at/over the cap', () => {
    expect(tenureSubscore(0)).toBe(0)
    expect(tenureSubscore(TENURE_FULL_MONTHS)).toBe(100)
    expect(tenureSubscore(TENURE_FULL_MONTHS + 99)).toBe(100)
    expect(tenureSubscore(TENURE_FULL_MONTHS / 2)).toBe(50)
  })
})

describe('disciplineSubscore', () => {
  it('100 when clean', () => expect(disciplineSubscore(0, 0)).toBe(100))
  it('drops with cases and penalty days, floored at 0', () => {
    expect(disciplineSubscore(1, 0)).toBe(88)       // 100 - 12
    expect(disciplineSubscore(1, 4)).toBe(76)       // 100 - 12 - 12
    expect(disciplineSubscore(20, 99)).toBe(0)
  })
})

describe('attendanceSubscore', () => {
  it('100 when no violations, drops 8/violation floored at 0', () => {
    expect(attendanceSubscore(0)).toBe(100)
    expect(attendanceSubscore(3)).toBe(76)
    expect(attendanceSubscore(50)).toBe(0)
  })
})

describe('trainingSubscore', () => {
  it('null when not enrolled', () =>
    expect(trainingSubscore({ enrolled: false, requiredComplete: null, overallPct: null })).toBeNull())
  it('100 when required complete', () =>
    expect(trainingSubscore({ enrolled: true, requiredComplete: true, overallPct: 80 })).toBe(100))
  it('uses overallPct when enrolled but not complete', () =>
    expect(trainingSubscore({ enrolled: true, requiredComplete: false, overallPct: 42.6 })).toBe(43))
  it('floors a corrupt negative overallPct at 0', () =>
    expect(trainingSubscore({ enrolled: true, requiredComplete: false, overallPct: -5 })).toBe(0))
})

describe('monthsBetween', () => {
  it('null on missing start', () => expect(monthsBetween(null, '2026-06-15')).toBeNull())
  it('whole months between dates', () => expect(monthsBetween('2025-06-15', '2026-06-15')).toBe(12))
})

describe('buildSubscores', () => {
  const sig: GuardSignals = {
    iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0,
    experienceMonths: null,
    training: { enrolled: false, requiredComplete: null, overallPct: null },
  }
  it('returns all 7 factors in fixed order with weights + details', () => {
    const subs = buildSubscores(
      { distanceKm: 5, commuteMinutes: 20, commuteCalibrated: false, startDate: '2025-06-15', signals: sig, asOf: '2026-06-15' },
      DEFAULT_FIT_WEIGHTS,
    )
    expect(subs.map(s => s.key)).toEqual(['distance', 'commute', 'discipline', 'attendance', 'tenure', 'experience', 'training'])
    expect(subs[0].weight).toBe(0.35)
    expect(subs[1].weight).toBe(0.10)
    expect(subs.find(s => s.key === 'commute')!.value).toBe(Math.round(100 * (1 - 20 / 240)))
    expect(subs.find(s => s.key === 'training')!.value).toBeNull()
    expect(subs.find(s => s.key === 'discipline')!.detail).toMatch(/no .*cases/i)
  })
})

describe('commuteSubscore', () => {
  it('null when minutes unknown', () => expect(commuteSubscore(null)).toBeNull())
  it('100 at 0 min, 0 at/over the 4h cap, linear between', () => {
    expect(commuteSubscore(0)).toBe(100)
    expect(commuteSubscore(MAX_USEFUL_COMMUTE_MINUTES)).toBe(0)
    expect(commuteSubscore(MAX_USEFUL_COMMUTE_MINUTES * 2)).toBe(0)
    expect(commuteSubscore(MAX_USEFUL_COMMUTE_MINUTES / 2)).toBe(50)
  })
})

describe('personalSpeedKmh', () => {
  it('null without both a distance and a claim', () => {
    expect(personalSpeedKmh(null, 60)).toBeNull()
    expect(personalSpeedKmh(10, null)).toBeNull()
  })
  it('km over claimed hours', () => expect(personalSpeedKmh(20, 60)).toBe(20))
  it('clamped to [5, 60] so junk claims cannot explode estimates', () => {
    expect(personalSpeedKmh(1, 600)).toBe(5)    // "10 hours for 1 km"
    expect(personalSpeedKmh(200, 30)).toBe(60)  // "30 min for 200 km"
  })
  it('null under 0.5 km (division noise) or non-positive claim', () => {
    expect(personalSpeedKmh(0.3, 30)).toBeNull()
    expect(personalSpeedKmh(10, 0)).toBeNull()
  })
})

describe('commuteMinutesForKm', () => {
  it('null distance → null', () => expect(commuteMinutesForKm(null, null)).toBeNull())
  it('defaults to the shared 15 km/h heuristic', () => expect(commuteMinutesForKm(15, null)).toBe(60))
  it('uses the personal speed when given', () => expect(commuteMinutesForKm(15, 30)).toBe(30))
})

describe('experienceSubscore', () => {
  it('null months → null (drops out)', () => expect(experienceSubscore(null)).toBeNull())
  it('0 months → 0', () => expect(experienceSubscore(0)).toBe(0))
  it('full at EXPERIENCE_FULL_MONTHS', () => expect(experienceSubscore(EXPERIENCE_FULL_MONTHS)).toBe(100))
  it('caps beyond full', () => expect(experienceSubscore(EXPERIENCE_FULL_MONTHS * 2)).toBe(100))
  it('linear halfway', () => expect(experienceSubscore(EXPERIENCE_FULL_MONTHS / 2)).toBe(50))

  it('buildSubscores emits a 6th experience factor with a non-null value', () => {
    const subs = buildSubscores(
      { distanceKm: 1, commuteMinutes: null, commuteCalibrated: false, startDate: '2024-01-01', asOf: '2026-06-16',
        signals: { iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0, experienceMonths: 60,
                   training: { enrolled: false, requiredComplete: null, overallPct: null } } },
      DEFAULT_FIT_WEIGHTS,
    )
    const exp = subs.find((s) => s.key === 'experience')
    expect(exp).toBeTruthy()
    expect(exp!.value).toBe(50)
    expect(subs).toHaveLength(7)
  })
})
