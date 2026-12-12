import { describe, it, expect } from 'vitest'
import { buildEmployeeActiveFilters, buildEmployeeFilterSummary, type EmployeeListFilter, serializeEmployeeFilter, parseEmployeeFilter, parseCohort, applyCohortFilter, EMPLOYEE_COHORTS } from './list-filter'

const FULL: EmployeeListFilter = { tier: 'active', status: 'on_duty', det: 'det-1', code: 'SG123', q: 'cruz', reapplied: true, rehiredAwol: true, medicalExpired: true }

describe('buildEmployeeFilterSummary', () => {
  it('joins active filters into a human string', () => {
    expect(buildEmployeeFilterSummary(FULL, { 'det-1': 'McDo Katipunan' }, { on_duty: 'On Duty' })).toBe(
      'Tier: Active · Status: On Duty · Detachment: McDo Katipunan · Code: SG123 · Search: “cruz” · Reapplied · Rehired after AWOL · Medical expired',
    )
  })
  it('returns "All employees" when nothing is active', () => {
    expect(buildEmployeeFilterSummary({}, {}, {})).toBe('All employees')
  })
})

describe('buildEmployeeActiveFilters', () => {
  it('one chip per active filter; clearHref drops just that key', () => {
    const chips = buildEmployeeActiveFilters(FULL, { 'det-1': 'McDo Katipunan' }, { on_duty: 'On Duty' }, '/base')
    expect(chips.map((c) => c.key)).toEqual(['tier', 'status', 'det', 'code', 'q', 'reapplied', 'rehiredAwol', 'medicalExpired'])
    const det = chips.find((c) => c.key === 'det')!
    expect(det.label).toBe('Detachment: McDo Katipunan')
    expect(det.clearHref).toContain('tier=active')
    expect(det.clearHref).not.toContain('det=det-1')
    const rehired = chips.find((c) => c.key === 'rehiredAwol')!
    expect(rehired.label).toBe('Rehired after AWOL')
    expect(rehired.clearHref).toContain('reapplied=1')
    expect(rehired.clearHref).not.toContain('rehiredAwol=1')
    // Two cohort facets coexist: clearing one must leave the other in the URL,
    // or dismissing a chip would silently widen the result set.
    const medical = chips.find((c) => c.key === 'medicalExpired')!
    expect(medical.label).toBe('Medical expired')
    expect(medical.clearHref).toContain('rehiredAwol=1')
    expect(medical.clearHref).not.toContain('medicalExpired=1')
    expect(rehired.clearHref).toContain('medicalExpired=1')
  })
  it('returns [] when nothing is active', () => {
    expect(buildEmployeeActiveFilters({}, {}, {}, '/base')).toEqual([])
  })
})

describe('serialize/parse employee filter (bulk SerializedFilter)', () => {
  it('round-trips all fields', () => {
    const f = { tier: 'active' as const, status: 'on_duty', det: 'det-1', code: 'SG1', q: 'cruz', reapplied: true, rehiredAwol: true, medicalExpired: true }
    const s = serializeEmployeeFilter(f)
    expect(s).toEqual({ tier: 'active', status: 'on_duty', det: 'det-1', code: 'SG1', q: 'cruz', reapplied: true, rehiredAwol: true, medicalExpired: true })
    expect(parseEmployeeFilter(s)).toEqual(f)
  })
  it('drops empties and ignores junk', () => {
    expect(serializeEmployeeFilter({})).toEqual({})
    expect(parseEmployeeFilter({ tier: '', reapplied: false, rehiredAwol: false, medicalExpired: false, junk: 'x' } as never)).toEqual({})
  })
  it('rejects a non-empty invalid tier', () => {
    expect(parseEmployeeFilter({ tier: 'bogus' } as never)).toEqual({})
  })
})

// The view stopped excluding head office itself (migration 20260915190000), so
// this predicate IS the exclusion now. A read of
// v_employees_with_effective_detachment that skips it folds 13 office records
// into whatever guard headcount it was computing.
describe('cohort lens', () => {
  /** Minimal PostgREST-builder stand-in that records the calls made on it. */
  function fakeQuery() {
    const calls: { fn: string; args: unknown[] }[] = []
    const q: Record<string, unknown> = {}
    for (const fn of ['eq', 'neq']) {
      q[fn] = (...args: unknown[]) => { calls.push({ fn, args }); return q }
    }
    return { q, calls }
  }

  it('has exactly two cohorts', () => {
    expect([...EMPLOYEE_COHORTS]).toEqual(['field', 'office'])
  })

  it('parseCohort defaults everything unrecognised to the field workforce', () => {
    expect(parseCohort('office')).toBe('office')
    expect(parseCohort('field')).toBe('field')
    expect(parseCohort(undefined)).toBe('field')
    expect(parseCohort(null)).toBe('field')
    expect(parseCohort('')).toBe('field')
    expect(parseCohort('OFFICE')).toBe('field')   // exact match only
    expect(parseCohort('../office')).toBe('field')
  })

  it('narrows to the office rows only for the office cohort', () => {
    const { q, calls } = fakeQuery()
    applyCohortFilter(q, 'office')
    expect(calls).toEqual([{ fn: 'eq', args: ['employee_type', 'office'] }])
  })

  it('excludes the office rows for every other cohort — including undefined', () => {
    // employee_type is NOT NULL on employees, so neq reproduces the view's old
    // `IS DISTINCT FROM 'office'` predicate exactly.
    for (const c of ['field', undefined] as const) {
      const { q, calls } = fakeQuery()
      applyCohortFilter(q, c)
      expect(calls).toEqual([{ fn: 'neq', args: ['employee_type', 'office'] }])
    }
  })

  it('names the cohort in the summary line the export header uses', () => {
    expect(buildEmployeeFilterSummary({ cohort: 'office' }, {}, {})).toBe('Office staff')
    expect(buildEmployeeFilterSummary({ cohort: 'field' }, {}, {})).toBe('All employees')
  })

  it('has no dismissible chip of its own', () => {
    // The lens is the page's frame, not a filter narrowing a result set — a
    // clear-X would silently swap which workforce is on screen.
    const chips = buildEmployeeActiveFilters({ cohort: 'office' }, {}, {}, '/base')
    expect(chips).toEqual([])
  })

  it('rides along in every OTHER chip\'s clearHref', () => {
    const chips = buildEmployeeActiveFilters(
      { cohort: 'office', q: 'cruz', status: 'office_staff' }, {}, {}, '/base',
    )
    for (const c of chips) expect(c.clearHref).toContain('cohort=office')
    expect(chips.find((c) => c.key === 'q')!.clearHref).not.toContain('q=cruz')
  })

  it('round-trips through the bulk SerializedFilter', () => {
    expect(serializeEmployeeFilter({ cohort: 'office' })).toEqual({ cohort: 'office' })
    expect(parseEmployeeFilter({ cohort: 'office' } as never)).toEqual({ cohort: 'office' })
    // The default is absence, so it never bloats the serialized filter.
    expect(serializeEmployeeFilter({ cohort: 'field' })).toEqual({})
    expect(parseEmployeeFilter({ cohort: 'field' } as never)).toEqual({})
    expect(parseEmployeeFilter({ cohort: 'bogus' } as never)).toEqual({})
  })
})
