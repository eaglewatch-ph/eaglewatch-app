import { describe, it, expect } from 'vitest'
import { isBelowMinimum, guardsBelowMinimum, crewExperienceByDetachment } from './minimums'
import { DAYS_PER_YEAR } from './constants'
import type { GuardFact } from './types'

const yrs = (n: number) => n * DAYS_PER_YEAR
function fact(p: Partial<GuardFact> & Pick<GuardFact, 'id'>): GuardFact {
  return { id: p.id, det: p.det ?? null, st: p.st ?? 'on_duty', ew: p.ew ?? 0, out: p.out ?? 0, hs: p.hs ?? '2020-01-01', os: p.os ?? null, lx: p.lx ?? null }
}

describe('isBelowMinimum', () => {
  it('false when no minimum', () => expect(isBelowMinimum(0.5, null)).toBe(false))
  it('true when strictly below', () => expect(isBelowMinimum(2.9, 3)).toBe(true))
  it('false when meets exactly', () => expect(isBelowMinimum(3, 3)).toBe(false))
})

describe('guardsBelowMinimum', () => {
  const facts: GuardFact[] = [
    fact({ id: 'a', det: 'd1', ew: yrs(1), out: yrs(0.5), st: 'on_duty' }),
    fact({ id: 'b', det: 'd1', ew: yrs(4), st: 'on_duty' }),
    fact({ id: 'c', det: 'd1', ew: yrs(0.2), st: 'resigned' }),
    fact({ id: 'd', det: 'd2', ew: yrs(0.1), st: 'on_duty' }),
    fact({ id: 'e', det: null,  ew: yrs(0), st: 'on_duty' }),
  ]
  const minByDet = new Map<string, number>([['d1', 3]])
  const posted = new Set(['on_duty', 'borrowed'])

  it('includes only posted guards below their site minimum, using include-outside scope', () => {
    const rows = guardsBelowMinimum(facts, minByDet, 'all', posted)
    expect(rows.map(r => r.id)).toEqual(['a'])
    expect(rows[0].detachmentId).toBe('d1')
    expect(rows[0].minYears).toBe(3)
    expect(rows[0].totalYears).toBeCloseTo(1.5, 5)
  })
  it('EW scope ignores outside days', () => {
    const rows = guardsBelowMinimum(facts, minByDet, 'ew', posted)
    expect(rows.map(r => r.id)).toEqual(['a'])
    expect(rows[0].totalYears).toBeCloseTo(1.0, 5)
  })
})

describe('crewExperienceByDetachment', () => {
  const facts: GuardFact[] = [
    fact({ id: 'a', det: 'd1', ew: yrs(2) }),
    fact({ id: 'b', det: 'd1', ew: yrs(4) }),
    fact({ id: 'c', det: 'd2', ew: yrs(0.5) }),
    fact({ id: 'd', det: null, ew: yrs(9) }),
  ]
  it('averages years per detachment and bands the average', () => {
    const m = crewExperienceByDetachment(facts, 'ew')
    expect(m.get('d1')).toEqual({ avgYears: 3, crewSize: 2, band: '3-5y' })
    expect(m.get('d2')).toEqual({ avgYears: 0.5, crewSize: 1, band: '<1y' })
    expect(m.has('__none__')).toBe(false)
    expect(m.has(null as unknown as string)).toBe(false)
  })
})
