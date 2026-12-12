import { describe, it, expect } from 'vitest'
import { screenEmployee } from './comparator'
import type { ResolvedScreeningCriteria, ScreenableEmployee } from './types'
const criteria = (over: Partial<ResolvedScreeningCriteria>): ResolvedScreeningCriteria => ({
  min_age: null, max_age: null, min_height_cm: null, min_education: null,
  extra: {}, sources: { min_age: null, max_age: null, min_height_cm: null, min_education: null }, ...over,
})
const emp = (over: Partial<ScreenableEmployee>): ScreenableEmployee => ({
  birth_date: '2000-06-14', height_feet: 5, height_inches: 6, educational_attainment: 'College Graduate', ...over,
})
const ASOF = '2026-06-14'
describe('screenEmployee', () => {
  it('passes when no criteria are set', () => {
    const r = screenEmployee(emp({}), criteria({}), { asOf: ASOF })
    expect(r.pass).toBe(true)
    expect(r.failures).toHaveLength(0)
    expect(r.results.every((c) => !c.applicable)).toBe(true)
  })
  it('fails min_age when too young', () => {
    const r = screenEmployee(emp({ birth_date: '2010-01-01' }), criteria({ min_age: 21 }), { asOf: ASOF })
    expect(r.pass).toBe(false)
    const age = r.results.find((c) => c.key === 'age')!
    expect(age.pass).toBe(false)
    expect(age.required).toBe('≥ 21 yrs')
  })
  it('fails max_age when too old', () => {
    const r = screenEmployee(emp({ birth_date: '1970-01-01' }), criteria({ max_age: 45 }), { asOf: ASOF })
    expect(r.results.find((c) => c.key === 'age')!.pass).toBe(false)
  })
  it('passes age within [min,max]', () => {
    const r = screenEmployee(emp({}), criteria({ min_age: 21, max_age: 45 }), { asOf: ASOF })
    expect(r.results.find((c) => c.key === 'age')!.pass).toBe(true)
  })
  it('fails min height (5\'6" < 5\'8")', () => {
    const r = screenEmployee(emp({ height_feet: 5, height_inches: 6 }), criteria({ min_height_cm: 172.72 }), { asOf: ASOF })
    expect(r.results.find((c) => c.key === 'height')!.pass).toBe(false)
  })
  it('passes min height when tall enough', () => {
    const r = screenEmployee(emp({ height_feet: 6, height_inches: 0 }), criteria({ min_height_cm: 172.72 }), { asOf: ASOF })
    expect(r.results.find((c) => c.key === 'height')!.pass).toBe(true)
  })
  it('fails min education when below required rank', () => {
    const r = screenEmployee(emp({ educational_attainment: 'Highschool Graduate' }), criteria({ min_education: 'College Graduate' }), { asOf: ASOF })
    expect(r.results.find((c) => c.key === 'education')!.pass).toBe(false)
  })
  it('passes min education when at or above required rank', () => {
    const r = screenEmployee(emp({ educational_attainment: 'Post Graduate' }), criteria({ min_education: 'College Graduate' }), { asOf: ASOF })
    expect(r.results.find((c) => c.key === 'education')!.pass).toBe(true)
  })
  it('marks dataMissing (and fails overall) when criterion set but datum absent', () => {
    const r = screenEmployee(emp({ birth_date: null }), criteria({ min_age: 21 }), { asOf: ASOF })
    const age = r.results.find((c) => c.key === 'age')!
    expect(age.applicable).toBe(true)
    expect(age.dataMissing).toBe(true)
    expect(age.pass).toBe(false)
    expect(r.pass).toBe(false)
  })
})
