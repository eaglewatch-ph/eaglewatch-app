import { describe, it, expect, beforeEach, vi } from 'vitest'

const audience = vi.hoisted(() => vi.fn())
const ciAudience = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: () => audience(), ciRatesAudience: () => ciAudience() }))
import { employeeCoachingHref, employeeCiCoachingHref, profileCoachingHrefs } from '../coaching-href'

beforeEach(() => { audience.mockReset(); ciAudience.mockReset() })

// MUTATION: drop the audience check (or the guard check) -> a case below goes red.
describe('employeeCoachingHref (HR guard profile "UIR AI coaching →")', () => {
  it('a guard + an eligible viewer ⇒ the guard\'s UIR history coaching card', async () => {
    audience.mockResolvedValue(true)
    expect(await employeeCoachingHref('guard', 'e1')).toBe('/dashboard/reports/securityassistant/uir/guards/e1/history#ai-coaching')
  })
  it('audience false ⇒ null', async () => {
    audience.mockResolvedValue(false)
    expect(await employeeCoachingHref('guard', 'e1')).toBeNull()
  })
  it('a non-guard (or unknown type) ⇒ null, and the audience is not even asked', async () => {
    audience.mockResolvedValue(true)
    for (const t of ['sa', 'supervisor', null, undefined]) expect(await employeeCoachingHref(t, 'e1')).toBeNull()
    expect(audience).not.toHaveBeenCalled()
  })
})

// MUTATION: drop the ciRatesAudience check (or the 'sa' check) -> a case below goes red.
describe('employeeCiCoachingHref (HR SA profile "CI AI coaching →")', () => {
  it('an SA + an eligible viewer ⇒ the SA\'s CI coaching page', async () => {
    ciAudience.mockResolvedValue(true)
    expect(await employeeCiCoachingHref('sa', 'e1')).toBe('/dashboard/reports/securityassistant/critical-incident/stats/sa/e1/coaching')
  })
  it('audience false ⇒ null', async () => {
    ciAudience.mockResolvedValue(false)
    expect(await employeeCiCoachingHref('sa', 'e1')).toBeNull()
  })
  it('a non-SA (or unknown type) ⇒ null, and the audience is not even asked', async () => {
    ciAudience.mockResolvedValue(true)
    for (const t of ['guard', 'supervisor', null, undefined]) expect(await employeeCiCoachingHref(t, 'e1')).toBeNull()
    expect(ciAudience).not.toHaveBeenCalled()
  })
})

// The HR employee page's call site (app/dashboard/admin/human-resources/employees/[id]/page.tsx passes employee_type and the
// route id here and hands both results to EmployeeProfile as coachingHref / ciCoachingHref).
// MUTATION: swap the two results, pass the wrong id, or drop one of the two calls -> a case below goes red.
describe('profileCoachingHrefs (the HR page call site)', () => {
  const UIR = '/dashboard/reports/securityassistant/uir/guards/e7/history#ai-coaching'
  const CI = '/dashboard/reports/securityassistant/critical-incident/stats/sa/e7/coaching'
  it('a guard + both audiences on ⇒ only the UIR link', async () => {
    audience.mockResolvedValue(true); ciAudience.mockResolvedValue(true)
    expect(await profileCoachingHrefs('guard', 'e7')).toEqual({ coachingHref: UIR, ciCoachingHref: null })
  })
  it('an SA + both audiences on ⇒ only the CI link', async () => {
    audience.mockResolvedValue(true); ciAudience.mockResolvedValue(true)
    expect(await profileCoachingHrefs('sa', 'e7')).toEqual({ coachingHref: null, ciCoachingHref: CI })
  })
  it('audience false ⇒ neither link, for a guard and for an SA', async () => {
    audience.mockResolvedValue(false); ciAudience.mockResolvedValue(false)
    expect(await profileCoachingHrefs('guard', 'e7')).toEqual({ coachingHref: null, ciCoachingHref: null })
    expect(await profileCoachingHrefs('sa', 'e7')).toEqual({ coachingHref: null, ciCoachingHref: null })
  })
  it('only the audience for the employee\'s own kind is off ⇒ just that link is hidden', async () => {
    audience.mockResolvedValue(false); ciAudience.mockResolvedValue(true)
    expect(await profileCoachingHrefs('guard', 'e7')).toEqual({ coachingHref: null, ciCoachingHref: null })
    expect(await profileCoachingHrefs('sa', 'e7')).toEqual({ coachingHref: null, ciCoachingHref: CI })
  })
  it('any other employee type (or none) ⇒ neither link', async () => {
    audience.mockResolvedValue(true); ciAudience.mockResolvedValue(true)
    for (const t of ['supervisor', null, undefined]) expect(await profileCoachingHrefs(t, 'e7')).toEqual({ coachingHref: null, ciCoachingHref: null })
  })
})
