import { describe, it, expect } from 'vitest'
import { classifyDeploymentFit, OVERQUALIFIED_EDU_MARGIN } from './classify'
import type { ResolvedScreeningCriteria } from '@/lib/screening/types'
import type { ScreenableEmployee } from '@/lib/screening/types'

const crit = (over: Partial<ResolvedScreeningCriteria>): ResolvedScreeningCriteria => ({
  min_age: null, max_age: null, min_height_cm: null, min_education: null, extra: {},
  sources: { min_age: null, max_age: null, min_height_cm: null, min_education: null }, ...over,
})
const emp = (over: Partial<ScreenableEmployee>): ScreenableEmployee => ({
  birth_date: '1990-01-01', height_feet: 5, height_inches: 8, educational_attainment: 'College Graduate', ...over,
})

describe('classifyDeploymentFit', () => {
  it('ok when no criteria are set (cannot judge)', () => {
    expect(classifyDeploymentFit(emp({}), crit({}), '2026-06-15').kind).toBe('ok')
  })
  it('misfit when the guard fails an applicable criterion', () => {
    const r = classifyDeploymentFit(emp({ educational_attainment: 'Highschool Graduate' }), crit({ min_education: 'College Graduate' }), '2026-06-15')
    expect(r.kind).toBe('misfit')
    expect(r.failures.map(f => f.key)).toContain('education')
  })
  it('overqualified when education exceeds a low requirement by the margin', () => {
    const r = classifyDeploymentFit(emp({ educational_attainment: 'College Graduate' }), crit({ min_education: 'Highschool Graduate' }), '2026-06-15')
    expect(r.kind).toBe('overqualified')
    expect(r.eduMargin).toBeGreaterThanOrEqual(OVERQUALIFIED_EDU_MARGIN)
  })
  it('misfit takes precedence over overqualified', () => {
    // passes education by a lot but fails height → still a misfit
    const r = classifyDeploymentFit(emp({ educational_attainment: 'Post Graduate', height_feet: 5, height_inches: 0 }), crit({ min_education: 'Highschool Graduate', min_height_cm: 175 }), '2026-06-15')
    expect(r.kind).toBe('misfit')
  })
})
